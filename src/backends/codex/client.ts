/**
 * Codex backend — ChatGPT subscription via OpenAI's Responses API.
 *
 * Three things differ from every other backend here:
 *
 *  1. It speaks the **Responses** API (`instructions` + `input[]`), not chat
 *     completions, so messages need a different shape.
 *  2. **SSE is mandatory.** `stream: false` is not honoured, so a non-streaming
 *     caller is served by aggregating the stream ourselves.
 *  3. Model ids are gated by account type. On a ChatGPT (non-API) account the
 *     `-codex` suffixed ids return
 *     "not supported when using Codex with a ChatGPT account" — `gpt-5.6-sol`
 *     is the id that works. See `docs/phase-0-findings.md`.
 */

import { ProxyError, mapUpstreamStatus, upstream, toProxyError } from "../../errors.ts";
import { getFreshCredential, invalidateStoredCredential } from "../../auth/store.ts";
import { maskHeaders } from "../mask.ts";
import { sseEvents } from "../openai-compatible.ts";
import type {
  Backend, CompletionDelta, CompletionRequest, CompletionResult,
  FinishReason, NormalizedMessage, TokenUsage, ToolCall,
} from "../types.ts";
import { emptyUsage } from "../types.ts";

const API_URL = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_TIMEOUT_MS = 300_000;

function inputItems(messages: NormalizedMessage[]): unknown[] {
  const items: unknown[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: message.toolCallId ?? "",
        output: message.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
      });
      continue;
    }
    for (const call of message.toolCalls ?? []) {
      items.push({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      });
    }
    const content: unknown[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text) {
          content.push({
            // The Responses API distinguishes input from output text parts.
            type: message.role === "assistant" ? "output_text" : "input_text",
            text: part.text,
          });
        }
      } else {
        content.push({ type: "input_image", image_url: part.url });
      }
    }
    if (content.length > 0) items.push({ type: "message", role: message.role, content });
  }
  return items;
}

function buildBody(request: CompletionRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model.upstreamId,
    instructions: request.system ?? "You are a helpful assistant.",
    input: inputItems(request.messages),
    store: false,
    stream: true, // not optional on this endpoint
  };
  // NB: no `max_output_tokens`. The ChatGPT-account Codex endpoint rejects it
  // outright ("Unsupported parameter: max_output_tokens") even though the public
  // Responses API accepts it, so the caller's max_tokens cannot be enforced
  // upstream here — it is applied by the caller's own budgeting instead.

  if (request.model.caps.samplingParams && request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.effort && request.model.caps.effort.length > 0) {
    body["reasoning"] = { effort: request.effort };
  }

  const format = request.responseFormat;
  if (format?.type === "json_schema") {
    body["text"] = {
      format: { type: "json_schema", name: format.name, strict: format.strict, schema: format.schema },
    };
  } else if (format?.type === "json_object") {
    body["text"] = { format: { type: "json_object" } };
  }

  if (request.tools?.length) {
    body["tools"] = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
  if (request.toolChoice) {
    body["tool_choice"] =
      request.toolChoice.type === "tool" ? { type: "function", name: request.toolChoice.name }
      : request.toolChoice.type === "required" ? "required"
      : request.toolChoice.type;
  }
  return body;
}

function readUsage(raw: unknown): TokenUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const inputDetails = (usage["input_tokens_details"] ?? {}) as Record<string, unknown>;
  const outputDetails = (usage["output_tokens_details"] ?? {}) as Record<string, unknown>;
  return {
    promptTokens: num(usage["input_tokens"]),
    completionTokens: num(usage["output_tokens"]),
    cachedTokens: num(inputDetails["cached_tokens"]),
    cacheWriteTokens: 0,
    reasoningTokens: num(outputDetails["reasoning_tokens"]),
  };
}

interface StreamState {
  text: string;
  toolCalls: Map<string, { id: string; name: string; args: string }>;
  usage: TokenUsage;
  finishReason: FinishReason;
  upstreamModel: string;
  incomplete: boolean;
}

export class CodexBackend implements Backend {
  readonly id = "codex" as const;
  readonly label = "Codex";

  constructor(private readonly maskEnabled = false) {}

  private async headers(): Promise<Record<string, string>> {
    const credential = await getFreshCredential("codex");
    return {
      "content-type": "application/json",
      authorization: `Bearer ${credential.token}`,
      // OpenAI-Beta and optional CLI-like identity — see backends/mask.ts
      ...maskHeaders("codex", this.maskEnabled),
      ...credential.headers, // carries chatgpt-account-id
    };
  }

  private async send(request: CompletionRequest): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await fetch(API_URL, {
        // This endpoint never legitimately redirects; following one could
        // only carry a live credential somewhere unintended.
        redirect: "error",
        method: "POST",
        headers: await this.headers(),
        body: JSON.stringify(buildBody(request)),
        signal: controller.signal,
      });
    } catch (error) {
      throw toProxyError(error);
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", onAbort);
    }
  }

  private async fail(response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { detail?: string; error?: { message?: string } };
      message = parsed.detail ?? parsed.error?.message ?? message;
    } catch { /* keep raw */ }
    // Our stored credential can be unexpired and still belong to a token family
    // the provider invalidated — a re-login does that. Only this 401 reveals it,
    // so drop ours and let the next request use the CLI's copy.
    if (response.status === 401) invalidateStoredCredential(this.id);
    throw mapUpstreamStatus(this.label, response.status, response.headers.get("retry-after"), message);
  }

  /** Shared event reducer, so streaming and aggregation cannot drift apart. */
  private async *events(request: CompletionRequest): AsyncGenerator<
    { delta: CompletionDelta } | { state: StreamState }
  > {
    const response = await this.send(request);
    if (!response.ok) await this.fail(response);
    if (!response.body) throw upstream("Codex returned no stream body", "empty_stream");

    const state: StreamState = {
      text: "",
      toolCalls: new Map(),
      usage: emptyUsage(),
      finishReason: "stop",
      upstreamModel: request.model.upstreamId,
      incomplete: false,
    };
    const toolOrder: string[] = [];
    // Argument deltas carry the `output_index` of the call they belong to, and
    // parallel calls interleave them. Routing by "most recently added call"
    // instead — which this did — puts one call's tail into another's arguments
    // and ships both with corrupt JSON.
    const callByOutputIndex = new Map<number, string>();

    for await (const raw of sseEvents(response.body)) {
      if (raw === "[DONE]") break;
      let event: {
        type?: string;
        delta?: string;
        item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string };
        response?: { model?: string; usage?: unknown; status?: string; incomplete_details?: { reason?: string } };
        output_index?: number;
      };
      try { event = JSON.parse(raw); } catch { continue; }

      switch (event.type) {
        case "response.output_text.delta":
          if (event.delta) {
            state.text += event.delta;
            yield { delta: { type: "text", text: event.delta } };
          }
          break;

        case "response.output_item.added":
          if (event.item?.type === "function_call") {
            const id = event.item.call_id ?? event.item.id ?? `call_${toolOrder.length}`;
            state.toolCalls.set(id, { id, name: event.item.name ?? "", args: "" });
            toolOrder.push(id);
            if (event.output_index !== undefined) callByOutputIndex.set(event.output_index, id);
            yield {
              delta: { type: "tool_call", index: toolOrder.length - 1, id, name: event.item.name ?? "" },
            };
          }
          break;

        case "response.function_call_arguments.delta": {
          // Fall back to the newest call only where the provider omits the
          // index — with a single call in flight that is the same thing.
          const id = event.output_index !== undefined
            ? callByOutputIndex.get(event.output_index)
            : toolOrder[toolOrder.length - 1];
          if (id && event.delta) {
            const call = state.toolCalls.get(id);
            if (call) call.args += event.delta;
            // Clients index tool calls by position, so a delta must carry the
            // position of its own call rather than of the newest one.
            const index = toolOrder.indexOf(id);
            yield {
              delta: {
                type: "tool_call",
                index: index >= 0 ? index : toolOrder.length - 1,
                argumentsDelta: event.delta,
              },
            };
          }
          break;
        }

        case "response.completed":
        case "response.incomplete":
          if (event.response?.model) state.upstreamModel = event.response.model;
          if (event.response?.usage) state.usage = readUsage(event.response.usage);
          if (event.type === "response.incomplete") {
            state.incomplete = true;
            state.finishReason =
              event.response?.incomplete_details?.reason === "max_output_tokens" ? "length" : "stop";
          }
          break;

        case "response.failed":
        case "error":
          throw upstream(`Codex stream failed: ${raw.slice(0, 200)}`, "stream_failed");

        default:
          break;
      }
    }

    if (state.toolCalls.size > 0 && !state.incomplete) state.finishReason = "tool_calls";
    yield { state };
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    // SSE is mandatory upstream, so a non-streaming caller is served by draining
    // the stream and folding it into a single result.
    let final: StreamState | null = null;
    for await (const event of this.events(request)) {
      if ("state" in event) final = event.state;
    }
    if (!final) throw upstream("Codex produced no response", "empty_response");

    // Reasoning-only truncation, which the OpenAI-compatible backend already
    // guards against and this one did not. GPT-5.6 reasons before it answers, so
    // a tight budget is spent entirely on thinking and the turn ends
    // `incomplete` with nothing visible. Without this the caller gets HTTP 200
    // and an empty string — a successful, blank completion with no explanation,
    // which is the exact failure this proxy documents as a headline trap.
    if (final.text === "" && final.toolCalls.size === 0 && final.finishReason === "length") {
      throw new ProxyError(
        502,
        "upstream_error",
        `Codex spent the entire ${request.maxTokens}-token output budget on reasoning and produced ` +
          `no visible content. Raise max_tokens (this model needs at least ` +
          `${request.model.caps.reasoningBudgetFloor ?? 1024}), or lower the reasoning effort.`,
        { code: "reasoning_budget_exhausted" },
      );
    }

    const toolCalls: ToolCall[] = [...final.toolCalls.values()].map((call) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.args || "{}") as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch { args = { __unparsed_arguments: call.args }; }
      return { id: call.id, name: call.name, arguments: args };
    });

    return {
      text: final.text,
      toolCalls,
      finishReason: final.finishReason,
      usage: final.usage,
      upstreamModel: final.upstreamModel,
      structuredOutputMode: request.responseFormat ? "strict" : "none",
    };
  }

  async *stream(request: CompletionRequest): AsyncIterable<CompletionDelta> {
    for await (const event of this.events(request)) {
      if ("delta" in event) yield event.delta;
      else {
        yield {
          type: "finish",
          finishReason: event.state.finishReason,
          usage: event.state.usage,
          upstreamModel: event.state.upstreamModel,
        };
      }
    }
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const response = await fetch(API_URL, {
        // This endpoint never legitimately redirects; following one could
        // only carry a live credential somewhere unintended.
        redirect: "error",
        method: "POST",
        headers: await this.headers(),
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          instructions: "You are a helpful assistant.",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly: OK" }] }],
          store: false,
          stream: true,
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        // The health path does its own fetch and never reaches `fail()`, so
        // without this the self-heal that real traffic gets does not apply here
        // — and `doctor` reports a backend broken that the next request would
        // have fixed by itself.
        if (response.status === 401) invalidateStoredCredential(this.id);
        const text = await response.text().catch(() => "");
        return { ok: false, detail: `HTTP ${response.status} ${text.slice(0, 120).replace(/\s+/g, " ")}` };
      }
      const text = await response.text();
      return text.includes("response.completed")
        ? { ok: true, detail: `ok (sse ${text.length}B)` }
        : { ok: false, detail: "stream ended without response.completed" };
    } catch (error) {
      return { ok: false, detail: String(error).slice(0, 120) };
    }
  }
}
