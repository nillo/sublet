/**
 * Shared backend for upstreams that already speak OpenAI's chat dialect.
 *
 * Covers z.ai, Grok Build and OpenRouter — three of the five backends — so the
 * per-provider files are reduced to a URL, a header set and a capability note.
 * Only Anthropic (Messages) and Codex (Responses) need real translation.
 */

import { ProxyError, badRequest, mapUpstreamStatus, upstream, toProxyError } from "../errors.ts";
import { stripJsonFence } from "../openai/respond.ts";
import { invalidateStoredCredential } from "../auth/store.ts";
import type {
  Backend, BackendId, CompletionDelta, CompletionRequest, CompletionResult,
  FinishReason, NormalizedMessage, TokenUsage, ToolCall,
} from "./types.ts";
import { emptyUsage } from "./types.ts";

export interface OpenAICompatibleConfig {
  id: BackendId;
  label: string;
  baseUrl: string;
  /** Resolved per request so a rotated credential is picked up without a restart. */
  auth: () => Promise<{ token: string; headers: Record<string, string> }>;
  /** Static headers required by the provider (e.g. Grok's client version). */
  staticHeaders?: Record<string, string>;
  /** Cheapest model id, used for the health check. */
  healthModel: string;
  requestTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/** Synthetic tool used to force structure out of advisory-JSON backends. */
const STRUCTURED_TOOL_NAME = "emit_structured_response";

function messagesToWire(system: string | null, messages: NormalizedMessage[]): unknown[] {
  const wire: unknown[] = [];
  if (system) wire.push({ role: "system", content: system });

  for (const message of messages) {
    if (message.role === "tool") {
      wire.push({
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
      });
      continue;
    }
    const textParts = message.content.filter((p) => p.type === "text");
    const imageParts = message.content.filter((p) => p.type === "image");

    const content = imageParts.length > 0
      ? [
          ...textParts.map((p) => ({ type: "text", text: p.type === "text" ? p.text : "" })),
          ...imageParts.map((p) => ({ type: "image_url", image_url: { url: p.type === "image" ? p.url : "" } })),
        ]
      : textParts.map((p) => (p.type === "text" ? p.text : "")).join("");

    if (message.role === "assistant" && message.toolCalls?.length) {
      wire.push({
        role: "assistant",
        content: typeof content === "string" && content.length === 0 ? null : content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      });
      continue;
    }
    wire.push({ role: message.role, content });
  }
  return wire;
}

function mapFinishReason(raw: unknown): FinishReason {
  switch (raw) {
    case "length": return "length";
    case "tool_calls":
    case "function_call": return "tool_calls";
    case "content_filter": return "content_filter";
    default: return "stop";
  }
}

function readUsage(raw: unknown): TokenUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const promptDetails = (usage["prompt_tokens_details"] ?? {}) as Record<string, unknown>;
  const completionDetails = (usage["completion_tokens_details"] ?? {}) as Record<string, unknown>;
  return {
    promptTokens: num(usage["prompt_tokens"]),
    completionTokens: num(usage["completion_tokens"]),
    cachedTokens: num(promptDetails["cached_tokens"]),
    cacheWriteTokens: 0,
    reasoningTokens: num(completionDetails["reasoning_tokens"]),
  };
}

export class OpenAICompatibleBackend implements Backend {
  readonly id: BackendId;
  readonly label: string;

  constructor(private readonly config: OpenAICompatibleConfig) {
    this.id = config.id;
    this.label = config.label;
  }

  /**
   * Decide how to ask for structured output on this backend.
   *
   * A backend whose `response_format` support is only advisory will happily
   * return 200 and ignore the schema. Measured on z.ai: a small schema comes
   * back as markdown-fenced JSON, and a large one comes back as prose with a
   * `# Heading` — no error either time. Forced tool calling *is* honoured
   * there, so for advisory backends we route schema requests through a
   * synthetic tool instead of trusting `response_format`.
   */
  private structuredPlan(request: CompletionRequest): "native" | "tool" | "none" {
    const format = request.responseFormat;
    if (!format || format.type !== "json_schema") return format ? "native" : "none";
    if (request.model.caps.jsonSchema === "strict") return "native";
    if (request.model.caps.toolFallback) return "tool";
    if (request.model.caps.jsonSchema === "none") {
      // No rung of the ladder is available. Fail here rather than send the
      // request and hand back prose the caller will try to JSON.parse.
      throw badRequest(
        `${request.model.id} has no working structured-output path on the ${this.label} backend. ` +
          `Omit response_format and validate client-side, or use a model whose /v1/models entry ` +
          `lists "response_format" in supported_parameters.`,
        "structured_output_unsupported",
      );
    }
    return "native";
  }

  private buildBody(request: CompletionRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model.upstreamId,
      messages: messagesToWire(request.system, request.messages),
      max_tokens: request.maxTokens,
      stream: request.stream,
    };
    // Normalisation already dropped these for models that reject them, so
    // anything still present here is safe to forward.
    if (request.temperature !== undefined) body["temperature"] = request.temperature;
    if (request.topP !== undefined) body["top_p"] = request.topP;
    if (request.topK !== undefined) body["top_k"] = request.topK;
    if (request.seed !== undefined) body["seed"] = request.seed;
    if (request.stop) body["stop"] = request.stop;
    if (request.effort) body["reasoning_effort"] = request.effort;

    const plan = this.structuredPlan(request);
    const format = request.responseFormat;

    if (plan === "tool" && format?.type === "json_schema") {
      // Route the schema through a forced tool call; its arguments become the
      // response body. Honoured where `response_format` is merely advisory.
      body["tools"] = [{
        type: "function",
        function: {
          name: STRUCTURED_TOOL_NAME,
          description: "Emit the response as structured data matching the provided schema.",
          parameters: format.schema,
        },
      }];
      body["tool_choice"] = { type: "function", function: { name: STRUCTURED_TOOL_NAME } };
    } else {
      if (format) {
        body["response_format"] =
          format.type === "json_schema"
            ? { type: "json_schema", json_schema: { name: format.name, strict: format.strict, schema: format.schema } }
            : { type: format.type };
      }
      if (request.tools?.length) {
        body["tools"] = request.tools.map((tool) => ({
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        }));
      }
      if (request.toolChoice) {
        body["tool_choice"] =
          request.toolChoice.type === "tool"
            ? { type: "function", function: { name: request.toolChoice.name } }
            : request.toolChoice.type === "required" ? "required"
            : request.toolChoice.type;
      }
    }
    if (request.stream) body["stream_options"] = { include_usage: true };
    return body;
  }

  private async send(request: CompletionRequest): Promise<Response> {
    const { token, headers } = await this.config.auth();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    request.signal.addEventListener("abort", onAbort, { once: true });

    try {
      return await fetch(`${this.config.baseUrl}/chat/completions`, {
        // This endpoint never legitimately redirects; following one could
        // only carry a live credential somewhere unintended.
        redirect: "error",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          ...this.config.staticHeaders,
          ...headers,
        },
        body: JSON.stringify(this.buildBody(request)),
        signal: controller.signal,
      });
    } catch (error) {
      throw toProxyError(error);
    } finally {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", onAbort);
    }
  }

  private async fail(response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; detail?: string };
      const err = parsed.error;
      message = (typeof err === "string" ? err : err?.message) ?? parsed.detail ?? message;
    } catch { /* keep raw text */ }
    // Our stored credential can be unexpired and still belong to a token family
    // the provider invalidated — a re-login does that. Only this 401 reveals it,
    // so drop ours and let the next request use the CLI's copy.
    if (response.status === 401) invalidateStoredCredential(this.id);
    throw mapUpstreamStatus(this.label, response.status, response.headers.get("retry-after"), message);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const response = await this.send({ ...request, stream: false });
    if (!response.ok) await this.fail(response);

    const json = (await response.json().catch(() => null)) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          /**
           * Separate chain-of-thought field used by z.ai/GLM and DeepSeek-style
           * APIs. Not part of the OpenAI spec, but if it is the only populated
           * field then `content` being empty is a truncation, not a real answer.
           */
          reasoning_content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
        finish_reason?: unknown;
      }>;
      usage?: unknown;
    } | null;

    const choice = json?.choices?.[0];
    if (!choice) throw upstream(`${this.label} returned no choices`, "empty_response");

    // Reasoning-only truncation. The upstream answers 200 with empty `content`,
    // a `length` finish and the whole budget spent in `reasoning_content` — so
    // a naive client sees a successful, blank completion and no explanation.
    // Surface it as a real error naming the fix instead.
    const reasoningOnly =
      (choice.message?.content ?? "") === "" &&
      (choice.message?.tool_calls ?? []).length === 0 &&
      choice.finish_reason === "length";
    if (reasoningOnly) {
      throw new ProxyError(
        502,
        "upstream_error",
        `${this.label} spent the entire ${request.maxTokens}-token output budget on reasoning and ` +
          `produced no visible content. Raise max_tokens (this model needs at least ` +
          `${request.model.caps.reasoningBudgetFloor ?? 1024}), or disable reasoning with ` +
          `"reasoning": {"enabled": false}.`,
        { code: "reasoning_budget_exhausted" },
      );
    }

    const plan = this.structuredPlan(request);
    let text = choice.message?.content ?? "";

    // Structured output arrived as a forced tool call — unwrap its arguments
    // back into message content so the caller sees the JSON it asked for
    // rather than a tool call it never requested.
    if (plan === "tool") {
      const structured = (choice.message?.tool_calls ?? [])
        .find((call) => call.function?.name === STRUCTURED_TOOL_NAME);
      if (structured?.function?.arguments) {
        return {
          text: structured.function.arguments,
          toolCalls: [],
          finishReason: "stop",
          usage: readUsage(json?.usage),
          upstreamModel: json?.model ?? request.model.upstreamId,
          structuredOutputMode: "tool",
        };
      }
    }

    // Advisory-JSON backends fence their output; unwrap only when JSON was asked for.
    if (request.responseFormat && request.responseFormat.type !== "text") {
      text = stripJsonFence(text);
    }

    const toolCalls: ToolCall[] = (choice.message?.tool_calls ?? []).map((call, index) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.function?.arguments ?? "{}") as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch { args = { __unparsed_arguments: call.function?.arguments ?? "" }; }
      return { id: call.id ?? `call_${index}`, name: call.function?.name ?? "", arguments: args };
    });

    return {
      text,
      toolCalls,
      // A truncated turn stays "length" even when tool calls are present.
      // Reporting "tool_calls" told the caller its call was complete, so it
      // would execute half-built arguments rather than retry with a larger
      // budget — and arguments are precisely what gets cut off first.
      finishReason: mapFinishReason(choice.finish_reason) === "length"
        ? "length"
        : toolCalls.length > 0
          ? "tool_calls"
          : mapFinishReason(choice.finish_reason),
      usage: readUsage(json?.usage),
      upstreamModel: json?.model ?? request.model.upstreamId,
      structuredOutputMode: request.responseFormat
        ? request.model.caps.jsonSchema === "strict" ? "strict" : "advisory"
        : "none",
    };
  }

  async *stream(request: CompletionRequest): AsyncIterable<CompletionDelta> {
    const response = await this.send({ ...request, stream: true });
    if (!response.ok) await this.fail(response);
    if (!response.body) throw upstream(`${this.label} returned no stream body`, "empty_stream");

    let usage = emptyUsage();
    let finishReason: FinishReason = "stop";
    let upstreamModel = request.model.upstreamId;

    // Rung 2 rides on a forced `emit_structured_response` call, so on this path
    // the tool is ours and the caller has never heard of it. `complete()` unwraps
    // it back into text; without the same treatment here a streaming client that
    // asked for JSON receives empty content plus a call to a tool it never
    // declared. Measured against z.ai: 1 tool-call delta, `text: ''`.
    //
    // The arguments arrive in fragments, so they are accumulated and emitted once
    // at the end rather than forwarded — a partial JSON delta is not JSON.
    const unwrapStructured = this.structuredPlan(request) === "tool" &&
      request.responseFormat?.type === "json_schema";
    let structuredArgs = "";

    for await (const event of sseEvents(response.body)) {
      if (event === "[DONE]") break;
      let parsed: {
        model?: string;
        choices?: Array<{
          delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
          finish_reason?: unknown;
        }>;
        usage?: unknown;
      };
      try { parsed = JSON.parse(event); } catch { continue; }

      if (parsed.model) upstreamModel = parsed.model;
      if (parsed.usage) usage = readUsage(parsed.usage);

      const choice = parsed.choices?.[0];
      if (!choice) continue;
      if (choice.delta?.content) yield { type: "text", text: choice.delta.content };
      for (const call of choice.delta?.tool_calls ?? []) {
        // Fragments after the first carry no name, so once this stream is known
        // to be a structured one every argument delta belongs to our tool. A
        // genuine caller-declared tool is never forced alongside it.
        if (unwrapStructured) {
          structuredArgs += call.function?.arguments ?? "";
          continue;
        }
        yield {
          type: "tool_call",
          index: call.index ?? 0,
          ...(call.id !== undefined ? { id: call.id } : {}),
          ...(call.function?.name !== undefined ? { name: call.function.name } : {}),
          ...(call.function?.arguments !== undefined ? { argumentsDelta: call.function.arguments } : {}),
        };
      }
      if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);
    }
    if (unwrapStructured && structuredArgs) {
      yield { type: "text", text: structuredArgs };
      // The turn produced the payload that was asked for, so it is a normal
      // completion — reporting `tool_calls` would describe a call the caller
      // cannot act on and never made.
      finishReason = "stop";
    }
    yield { type: "finish", finishReason, usage, upstreamModel };
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const { token, headers } = await this.config.auth();
      const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
        // This endpoint never legitimately redirects; following one could
        // only carry a live credential somewhere unintended.
        redirect: "error",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          ...this.config.staticHeaders,
          ...headers,
        },
        body: JSON.stringify({
          model: this.config.healthModel,
          // Above the highest reasoningBudgetFloor in the catalogue (glm-4.6, 2048),
          // so the probe cannot fail on the very trap it exists to detect.
          max_tokens: 4096,
          messages: [{ role: "user", content: "Reply with exactly: OK" }],
        }),
        signal: AbortSignal.timeout(30_000),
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
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      };
      const choice = json.choices?.[0];
      const content = choice?.message?.content ?? "";
      // An empty completion is a failure, not a pass. A reasoning model that
      // spends its whole budget thinking answers 200 with nothing in it, and
      // reporting that as healthy is how `doctor` ends up vouching for a backend
      // that returns blanks to every caller.
      if (content.trim() === "") {
        return {
          ok: false,
          detail: `answered 200 with empty content (finish_reason=${choice?.finish_reason ?? "?"}) — ` +
            `usually the whole output budget went to reasoning`,
        };
      }
      return { ok: true, detail: `ok (${JSON.stringify(content.slice(0, 24))})` };
    } catch (error) {
      return { ok: false, detail: String(error).slice(0, 120) };
    }
  }
}

/** Minimal SSE reader: yields each `data:` payload as a string. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split("\n")) {
          const trimmed = line.trimStart();
          if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}
