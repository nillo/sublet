/**
 * Claude Max backend — Anthropic Messages API over a subscription OAuth token.
 *
 * The two things that make this file non-obvious, both measured in Phase 0:
 *
 *  1. The first system block must be byte-exact
 *     "You are Claude Code, Anthropic's official CLI for Claude." Nothing may be
 *     interpolated into the system array either, because the second block
 *     carries `cache_control` and a single varying byte in the prefix
 *     invalidates the cache — visible only as a ~10x quota burn, never as an error.
 *
 *  2. Strict structured outputs compile to a decoding grammar with an
 *     undocumented size ceiling (~3.1KB accepted, ~3.9KB rejected). Real
 *     schemas exceed it routinely — a 32-member `anyOf` union was enough. So
 *     structured output is a ladder, not a switch. See `docs/phase-0-findings.md`.
 */

import { mapUpstreamStatus, schemaTooLarge, upstream, toProxyError } from "../../errors.ts";
import { getFreshCredential, invalidateStoredCredential } from "../../auth/store.ts";
import { maskHeaders, maskSystemPrefix } from "../mask.ts";
import { sanitizeForAnthropic, UnrepresentableSchemaError } from "./schema.ts";
import type {
  Backend, CompletionDelta, CompletionRequest, CompletionResult,
  FinishReason, NormalizedMessage, TokenUsage, ToolCall,
} from "../types.ts";
import { emptyUsage } from "../types.ts";

const API_URL = "https://api.anthropic.com/v1/messages";

/** Name for the synthetic tool used on rung 2 of the structured-output ladder. */
const STRUCTURED_TOOL_NAME = "emit_structured_response";

/** Byte-exact first system block — defined in `mask.ts` (Claude Code OAuth path). */
function claudeCodeSystem(): string {
  return maskSystemPrefix("claude-max") ?? "You are Claude Code, Anthropic's official CLI for Claude.";
}

const DEFAULT_TIMEOUT_MS = 300_000;

// ------------------------------------------------------------------ requests

function systemBlocks(callerSystem: string | null): unknown[] {
  const blocks: unknown[] = [{ type: "text", text: claudeCodeSystem() }];
  if (callerSystem) {
    // cache_control on the last block caches tools+system together. This is the
    // quota strategy, not an optimisation: a long run with a large stable
    // preamble is otherwise re-billed in full on every turn.
    blocks.push({ type: "text", text: callerSystem, cache_control: { type: "ephemeral" } });
  }
  return blocks;
}

function messagesToWire(messages: NormalizedMessage[]): unknown[] {
  const wire: unknown[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      wire.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: message.toolCallId ?? "",
          content: message.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
          ...(message.isError ? { is_error: true } : {}),
        }],
      });
      continue;
    }

    const content: unknown[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text) content.push({ type: "text", text: part.text });
      } else {
        const dataUrl = /^data:([^;]+);base64,(.*)$/.exec(part.url);
        content.push(
          dataUrl
            ? { type: "image", source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2] } }
            : { type: "image", source: { type: "url", url: part.url } },
        );
      }
    }
    for (const call of message.toolCalls ?? []) {
      content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
    }
    // Anthropic rejects an empty content array.
    if (content.length === 0) content.push({ type: "text", text: "" });
    wire.push({ role: message.role, content });
  }
  return wire;
}

type LadderRung = "strict" | "tool" | "none";

interface BuiltRequest {
  body: Record<string, unknown>;
  rung: LadderRung;
  /** Set when rung 2 is in use, so the response reader knows to unwrap the tool call. */
  structuredToolName?: string;
}

/**
 * Decide which structured-output mechanism to use and build the body.
 *
 * The pre-flight against `maxStrictSchemaBytes` is what keeps an oversize
 * schema from costing a round trip to discover a 400 we can predict locally.
 */
function buildRequest(request: CompletionRequest): BuiltRequest {
  const { model } = request;
  const body: Record<string, unknown> = {
    model: model.upstreamId,
    max_tokens: request.maxTokens,
    system: systemBlocks(request.system),
    messages: messagesToWire(request.messages),
  };

  if (model.caps.samplingParams) {
    if (request.temperature !== undefined) body["temperature"] = request.temperature;
    if (request.topP !== undefined) body["top_p"] = request.topP;
    if (request.topK !== undefined) body["top_k"] = request.topK;
  }
  if (request.stop?.length) body["stop_sequences"] = request.stop;

  // Reasoning.
  //
  // Thinking stays ON (at the cheapest effort) even when the caller didn't ask
  // for it. The tempting alternative — `thinking: {type: "disabled"}` to stop
  // reasoning eating the `max_tokens` budget — is actively harmful on this
  // family: with thinking disabled, Opus 5 intermittently writes a tool call
  // into its *visible text* instead of emitting a `tool_use` block. Reproduced
  // here as:
  //
  //   stop_reason: "tool_use", content: [{type:"text",
  //     text:"<invoke name=\"get_weather\">…"}]
  //
  // The turn returns 200, the tool never runs, and no error is raised — in an
  // agent loop that bogus text then poisons later turns. Disabled thinking can
  // also leak `<thinking>` tags into the response.
  //
  // The budget concern is real but is solved properly upstream of here, by the
  // reasoning-budget floor in `openai/normalize.ts`, so we don't need the
  // dangerous lever.
  const outputConfig: Record<string, unknown> = {};
  const wantsReasoning = request.reasoningEnabled === true || request.effort !== undefined;
  if (model.caps.effort.length > 0) {
    if (request.reasoningEnabled === false) {
      // Only honour an *explicit* opt-out, and warn-by-construction: `disabled`
      // is legal solely at effort <= high on models that gate it.
      body["thinking"] = { type: "disabled" };
      outputConfig["effort"] = "low";
    } else {
      body["thinking"] = { type: "adaptive" };
      outputConfig["effort"] = wantsReasoning ? (request.effort ?? "medium") : "low";
    }
  }

  // ---- structured output ladder -----------------------------------------
  let rung: LadderRung = "none";
  let structuredToolName: string | undefined;
  const format = request.responseFormat;

  if (format?.type === "json_schema") {
    let sanitized: Record<string, unknown>;
    try {
      sanitized = sanitizeForAnthropic(format.schema).schema;
    } catch (error) {
      if (error instanceof UnrepresentableSchemaError) {
        // Recursive or otherwise inexpressible. Fail locally and let the client
        // fall back — a 400 here is faster and more informative than upstream's.
        throw schemaTooLarge(JSON.stringify(format.schema).length, 0, "Claude");
      }
      throw error;
    }

    const size = JSON.stringify(sanitized).length;
    const limit = model.caps.maxStrictSchemaBytes;
    const fitsGrammar = limit == null || size <= limit;

    if (fitsGrammar) {
      outputConfig["format"] = { type: "json_schema", schema: sanitized };
      rung = "strict";
    } else if (model.caps.toolFallback) {
      // Rung 2: forced non-strict tool use. No grammar is compiled, so the size
      // ceiling does not apply — verified against a 10.8KB schema.
      body["tools"] = [{
        name: STRUCTURED_TOOL_NAME,
        description: "Emit the response as structured data matching the provided schema.",
        input_schema: sanitized,
      }];
      body["tool_choice"] = { type: "tool", name: STRUCTURED_TOOL_NAME };
      rung = "tool";
      structuredToolName = STRUCTURED_TOOL_NAME;
    } else {
      throw schemaTooLarge(size, limit ?? 0, "Claude");
    }
  } else if (format?.type === "json_object") {
    body["system"] = [
      ...systemBlocks(request.system),
      { type: "text", text: "Respond with exactly one JSON object and nothing else." },
    ];
  }

  // Caller-supplied tools. Skipped when rung 2 owns the tool slot, since
  // `tool_choice` is already pinned to the structured-output tool.
  if (rung !== "tool" && request.tools?.length) {
    body["tools"] = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: sanitizeForAnthropic(tool.parameters).schema,
    }));
    if (request.toolChoice) {
      body["tool_choice"] =
        request.toolChoice.type === "tool" ? { type: "tool", name: request.toolChoice.name }
        : request.toolChoice.type === "required" ? { type: "any" }
        : request.toolChoice.type === "none" ? { type: "none" }
        : { type: "auto" };
    }
  }

  if (Object.keys(outputConfig).length > 0) body["output_config"] = outputConfig;
  if (request.stream) body["stream"] = true;

  return { body, rung, ...(structuredToolName ? { structuredToolName } : {}) };
}

// ----------------------------------------------------------------- responses

function readUsage(raw: unknown): TokenUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const input = num(usage["input_tokens"]);
  const cacheRead = num(usage["cache_read_input_tokens"]);
  const cacheWrite = num(usage["cache_creation_input_tokens"]);
  return {
    // Inclusive total — consumers derive uncached = prompt - cached, which goes
    // negative if cache reads are excluded here.
    promptTokens: input + cacheRead + cacheWrite,
    completionTokens: num(usage["output_tokens"]),
    cachedTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: 0, // Anthropic does not report a thinking-token count
  };
}

function mapStopReason(raw: unknown): FinishReason {
  switch (raw) {
    case "max_tokens": return "length";
    case "tool_use": return "tool_calls";
    case "refusal": return "content_filter";
    default: return "stop";
  }
}

export class AnthropicBackend implements Backend {
  readonly id = "claude-max" as const;
  readonly label = "Claude";

  constructor(private readonly maskEnabled = false) {}

  private async headers(): Promise<Record<string, string>> {
    const credential = await getFreshCredential("claude-max");
    // Anthropic takes two credential kinds on two different headers. OAuth
    // tokens (`sk-ant-oat…`, what a Claude Max subscription yields) go in
    // `authorization`; console API keys (`sk-ant-api…`) go in `x-api-key` and
    // are rejected as a bearer. Sending everything as a bearer meant anyone who
    // put an API key in SUBLET_CLAUDE_TOKEN got a 401 with nothing pointing at
    // the header as the cause.
    const isApiKey = credential.token.startsWith("sk-ant-api");
    return {
      "content-type": "application/json",
      ...(isApiKey
        ? { "x-api-key": credential.token }
        : { authorization: `Bearer ${credential.token}` }),
      // Version, beta flags, UA — see backends/mask.ts
      ...maskHeaders("claude-max", this.maskEnabled),
      ...credential.headers,
    };
  }

  private async send(body: unknown, signal: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await fetch(API_URL, {
        // This endpoint never legitimately redirects; following one could
        // only carry a live credential somewhere unintended.
        redirect: "error",
        method: "POST",
        headers: await this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw toProxyError(error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async fail(response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      message = parsed.error?.message ?? message;
    } catch { /* keep raw */ }
    // Our stored credential can be unexpired and still belong to a token family
    // the provider invalidated — a re-login does that. Only this 401 reveals it,
    // so drop ours and let the next request use the CLI's copy.
    if (response.status === 401) invalidateStoredCredential(this.id);
    throw mapUpstreamStatus(this.label, response.status, response.headers.get("retry-after"), message);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const built = buildRequest(request);
    const response = await this.send(built.body, request.signal);
    if (!response.ok) await this.fail(response);

    const json = (await response.json().catch(() => null)) as {
      model?: string;
      stop_reason?: unknown;
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: unknown;
    } | null;
    if (!json) throw upstream("Claude returned an unparseable body", "invalid_upstream_json");

    const usage = readUsage(json.usage);
    const finishReason = mapStopReason(json.stop_reason);

    // A refusal is HTTP 200 with empty content. Reading content[0] blind would
    // throw here, so branch before touching it, and report it as a normal
    // completion with a content_filter finish reason rather than a 5xx.
    if (json.stop_reason === "refusal") {
      return {
        text: "", toolCalls: [], finishReason: "content_filter", usage,
        upstreamModel: json.model ?? request.model.upstreamId,
        structuredOutputMode: built.rung === "none" ? "none" : built.rung,
      };
    }

    const blocks = json.content ?? [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    const toolUses = blocks.filter((b) => b.type === "tool_use");

    // Rung 2: the structured payload arrived as a tool call. Unwrap it back into
    // message content so the caller sees the JSON it asked for, not a tool call
    // it never requested.
    if (built.structuredToolName) {
      const structured = toolUses.find((b) => b.name === built.structuredToolName);
      if (structured) {
        return {
          text: JSON.stringify(structured.input ?? {}),
          toolCalls: [],
          finishReason: "stop",
          usage,
          upstreamModel: json.model ?? request.model.upstreamId,
          structuredOutputMode: "tool",
        };
      }
    }

    const toolCalls: ToolCall[] = toolUses.map((block, index) => ({
      id: block.id ?? `call_${index}`,
      name: block.name ?? "",
      arguments: block.input ?? {},
    }));

    return {
      text,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : finishReason,
      usage,
      upstreamModel: json.model ?? request.model.upstreamId,
      structuredOutputMode: built.rung === "none" ? "none" : built.rung,
    };
  }

  async *stream(request: CompletionRequest): AsyncIterable<CompletionDelta> {
    const built = buildRequest(request);
    const response = await this.send({ ...built.body, stream: true }, request.signal);
    if (!response.ok) await this.fail(response);
    if (!response.body) throw upstream("Claude returned no stream body", "empty_stream");

    const { sseEvents } = await import("../openai-compatible.ts");
    let usage = emptyUsage();
    let finishReason: FinishReason = "stop";
    let upstreamModel = request.model.upstreamId;
    const toolIndex = new Map<number, { id: string; name: string }>();

    for await (const raw of sseEvents(response.body)) {
      let event: {
        type?: string;
        message?: { model?: string; usage?: unknown };
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: unknown };
        content_block?: { type?: string; id?: string; name?: string };
        index?: number;
        usage?: unknown;
      };
      try { event = JSON.parse(raw); } catch { continue; }

      switch (event.type) {
        case "message_start":
          if (event.message?.model) upstreamModel = event.message.model;
          if (event.message?.usage) usage = readUsage(event.message.usage);
          break;
        case "content_block_start":
          if (event.content_block?.type === "tool_use" && event.index != null) {
            const id = event.content_block.id ?? `call_${event.index}`;
            const name = event.content_block.name ?? "";
            toolIndex.set(event.index, { id, name });
            // Rung 2's synthetic tool is an implementation detail — never surface it.
            if (name !== built.structuredToolName) {
              yield { type: "tool_call", index: event.index, id, name };
            }
          }
          break;
        case "content_block_delta":
          if (event.delta?.type === "text_delta" && event.delta.text) {
            yield { type: "text", text: event.delta.text };
          } else if (event.delta?.type === "input_json_delta" && event.index != null) {
            const tool = toolIndex.get(event.index);
            const json = event.delta.partial_json ?? "";
            // On rung 2 the tool's arguments ARE the response body.
            if (tool && tool.name === built.structuredToolName) {
              if (json) yield { type: "text", text: json };
            } else if (json) {
              yield { type: "tool_call", index: event.index, argumentsDelta: json };
            }
          }
          break;
        case "message_delta":
          if (event.delta?.stop_reason) finishReason = mapStopReason(event.delta.stop_reason);
          if (event.usage) {
            const partial = readUsage(event.usage);
            usage = { ...usage, completionTokens: partial.completionTokens || usage.completionTokens };
          }
          break;
        default:
          break;
      }
    }
    // Rung 2 emitted the payload as text, so it is a normal stop, not tool_calls.
    if (built.structuredToolName && finishReason === "tool_calls") finishReason = "stop";
    yield { type: "finish", finishReason, usage, upstreamModel };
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
          model: "claude-haiku-4-5",
          max_tokens: 16,
          system: [{ type: "text", text: claudeCodeSystem() }],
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
      const json = (await response.json()) as { content?: Array<{ text?: string }> };
      return { ok: true, detail: `ok (${JSON.stringify(json.content?.[0]?.text ?? "")})` };
    } catch (error) {
      return { ok: false, detail: String(error).slice(0, 120) };
    }
  }
}
