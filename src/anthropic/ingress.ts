/**
 * Anthropic Messages API request -> internal CompletionRequest.
 *
 * This is what lets `ANTHROPIC_BASE_URL=http://127.0.0.1:8788` work for Claude
 * Code, Cline and OpenCode — and, because the internal request is
 * backend-agnostic, lets those tools run against z.ai, Grok or Codex rather
 * than only Anthropic.
 *
 * The dialect differs from OpenAI's in ways that matter:
 *  - `system` is top-level, not a message role
 *  - tool results are `user` messages carrying `tool_result` blocks, not a
 *    dedicated `tool` role
 *  - `max_tokens` is required
 *  - image sources are base64/url objects rather than data URLs
 */

import { badRequest, notFound } from "../errors.ts";
import type { BackendId } from "../backends/types.ts";
import type { ModelEntry } from "../catalog/models.ts";
import {
  normalizeBackendName, UnknownModelError, UnroutableModelError,
} from "../catalog/models.ts";
import { nullLogger, type Logger } from "../runtime/log.ts";
import { resolveAndLogRoute, type RoutePin, type SourcedPreference } from "../runtime/route.ts";
import type {
  CompletionRequest, ContentPart, Effort, NormalizedMessage,
  NormalizedTool, ResponseFormat, ToolCall, ToolChoice,
} from "../backends/types.ts";

const EFFORTS = new Set<Effort>(["low", "medium", "high", "xhigh", "max"]);
const REASONING_BUDGET_FLOOR = 1024;

export interface AnthropicMessagesRequest {
  model?: unknown;
  max_tokens?: unknown;
  system?: unknown;
  messages?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  top_k?: unknown;
  stop_sequences?: unknown;
  stream?: unknown;
  thinking?: { type?: unknown; budget_tokens?: unknown } | null;
  output_config?: { effort?: unknown; format?: unknown } | null;
  metadata?: unknown;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  source?: { type?: string; media_type?: string; data?: string; url?: string };
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface AnthropicNormalizeOptions {
  requestId: string;
  signal: AbortSignal;
  reasoningBudgetGuard: boolean;
  /** Serve uncatalogued models metered via OpenRouter. */
  meteredFallback?: boolean;
  /** Whether the OpenRouter backend has a usable credential. */
  meteredAvailable?: boolean;
  /** Model used when none is given or the requested one cannot be served. */
  defaultModel?: string;
  /** Replace an explicitly unknown model with `defaultModel`. Off by default. */
  substituteUnknownModels?: boolean;
  headerProvider?: string | undefined;
  /** Emits the `route` decision event. Omit to resolve without logging. */
  log?: Logger | undefined;
}

export interface AnthropicNormalizeResult {
  request: CompletionRequest;
  droppedParams: string[];
  adjustedMaxTokens: number | null;
  pinnedProvider: boolean;
  availableProviders: BackendId[];
  /** Set when the requested model was unservable and the default was used instead. */
  substitutedFor?: string | undefined;
}

const asString = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** `system` is either a bare string or an array of text blocks. */
function flattenSystem(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() ? raw : null;
  if (!Array.isArray(raw)) return null;
  const parts: string[] = [];
  for (const block of raw as AnthropicContentBlock[]) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** Anthropic images are structured sources; our internal shape uses a URL. */
function imageUrl(source: AnthropicContentBlock["source"]): string | null {
  if (!source) return null;
  if (source.type === "url" && source.url) return source.url;
  if (source.type === "base64" && source.data) {
    return `data:${source.media_type ?? "image/png"};base64,${source.data}`;
  }
  return null;
}

/** A tool_result's content may be a string or an array of blocks. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return (content as AnthropicContentBlock[])
    .map((block) => (block?.type === "text" ? block.text ?? "" : ""))
    .join("");
}

function normalizeMessages(raw: unknown): NormalizedMessage[] {
  if (!Array.isArray(raw)) throw badRequest("`messages` must be an array", "invalid_messages");
  const out: NormalizedMessage[] = [];

  for (const entry of raw as Array<{ role?: unknown; content?: unknown }>) {
    if (!entry || typeof entry !== "object") continue;
    const role = entry.role === "assistant" ? "assistant" : "user";

    if (typeof entry.content === "string") {
      out.push({ role, content: entry.content ? [{ type: "text", text: entry.content }] : [] });
      continue;
    }
    if (!Array.isArray(entry.content)) continue;

    const blocks = entry.content as AnthropicContentBlock[];
    let parts: ContentPart[] = [];
    const toolCalls: ToolCall[] = [];

    // A turn may mix tool results with text, and the order carries meaning:
    // `[tool_result, "now do X"]` is an instruction that follows the result.
    // Tool results become their own message in our internal shape, so anything
    // accumulated before one has to be flushed ahead of it — otherwise the text
    // is emitted after the loop and lands before results it was written after.
    const flushParts = (): void => {
      if (parts.length === 0) return;
      out.push({ role, content: parts });
      parts = [];
    };

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "text" && typeof block.text === "string") {
        if (block.text) parts.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const url = imageUrl(block.source);
        if (url) parts.push({ type: "image", url });
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id ?? `call_${toolCalls.length}`,
          name: block.name ?? "",
          arguments: block.input ?? {},
        });
      } else if (block.type === "tool_result") {
        // A tool_result rides inside a user turn in this dialect, but our
        // internal shape gives it its own role — so it becomes a separate
        // message rather than a part of this one.
        flushParts();
        out.push({
          role: "tool",
          content: [{ type: "text", text: toolResultText(block.content) }],
          ...(block.tool_use_id ? { toolCallId: block.tool_use_id } : {}),
          ...(block.is_error ? { isError: true } : {}),
        });
      }
      // `thinking` / `redacted_thinking` blocks are dropped: they are
      // model-internal, and replaying them to a different backend is meaningless.
    }

    if (parts.length > 0 || toolCalls.length > 0) {
      out.push({ role, content: parts, ...(toolCalls.length > 0 ? { toolCalls } : {}) });
    }
  }

  if (out.length === 0) throw badRequest("`messages` must contain at least one turn", "empty_messages");
  return out;
}

function normalizeTools(raw: unknown): NormalizedTool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: NormalizedTool[] = [];
  for (const entry of raw as Array<{ name?: unknown; description?: unknown; input_schema?: unknown; type?: unknown }>) {
    const name = asString(entry?.name);
    // Server-side tool definitions (web_search, bash, …) carry a `type` and no
    // input_schema. We cannot execute those, so skip rather than forward junk.
    if (!name || !entry?.input_schema) continue;
    tools.push({
      name,
      description: asString(entry.description) ?? "",
      parameters: entry.input_schema as Record<string, unknown>,
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function normalizeToolChoice(raw: unknown): ToolChoice | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const choice = raw as { type?: unknown; name?: unknown };
  switch (choice.type) {
    case "auto": return { type: "auto" };
    case "any": return { type: "required" };
    case "none": return { type: "none" };
    case "tool": {
      const name = asString(choice.name);
      return name ? { type: "tool", name } : { type: "required" };
    }
    default: return undefined;
  }
}

function normalizeResponseFormat(raw: unknown): ResponseFormat | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const format = raw as { type?: unknown; schema?: unknown };
  if (format.type !== "json_schema" || !format.schema || typeof format.schema !== "object") return undefined;
  return {
    type: "json_schema",
    name: "response",
    strict: true,
    schema: format.schema as Record<string, unknown>,
  };
}

/**
 * The Anthropic dialect has no body-level routing block, so the header is the
 * only preference channel here — but the shape matches the OpenAI side so both
 * can share one resolver wrapper.
 */
function providerPreference(headerProvider: string | undefined): SourcedPreference {
  const order: BackendId[] = [];
  const sources = new Map<BackendId, RoutePin>();
  if (headerProvider) {
    for (const name of headerProvider.split(",")) {
      const backend = normalizeBackendName(name);
      if (backend && !order.includes(backend)) {
        order.push(backend);
        sources.set(backend, "providerHeader");
      }
    }
  }
  return { order, sources, allowFallbacks: true };
}

export function normalizeAnthropicRequest(
  body: AnthropicMessagesRequest,
  options: AnthropicNormalizeOptions,
): AnthropicNormalizeResult {
  // A missing model is not an error: fall back to the configured default so a
  // client that never sets one still works.
  const provided = asString(body.model);
  const modelName = provided ?? options.defaultModel ?? null;
  if (!modelName) throw badRequest("`model` is required", "missing_model");

  // Anthropic requires max_tokens; be forgiving and default rather than reject,
  // since a caller pointed here from another dialect may omit it.
  const requestedMax = asNumber(body.max_tokens) ?? 4096;

  let model: ModelEntry;
  let pinnedProvider: boolean;
  let availableProviders: BackendId[];
  let substitutedFor: string | undefined;
  try {
    const route = resolveAndLogRoute(options.log ?? nullLogger, {
      input: modelName,
      modelProvided: provided != null,
      preference: providerPreference(options.headerProvider),
      allowMeteredFallback: options.meteredFallback !== false,
      meteredAvailable: options.meteredAvailable !== false,
      defaultModel: options.substituteUnknownModels ? options.defaultModel : undefined,
      dialect: "anthropic",
      requestId: options.requestId,
    });
    model = route.model;
    pinnedProvider = route.pinned;
    availableProviders = route.available;
    if (route.substitutedFor) substitutedFor = route.substitutedFor;
  } catch (error) {
    if (error instanceof UnknownModelError) throw badRequest(error.message, "model_not_found");
    if (error instanceof UnroutableModelError) throw notFound(error.message, "model_not_available_on_provider");
    throw error;
  }

  const droppedParams: string[] = [];
  let maxTokens = Math.max(1, Math.min(Math.floor(requestedMax), model.maxOutput));

  // Reasoning intent, expressed the Anthropic way.
  const thinkingType = asString(body.thinking?.type);
  const effortRaw = asString(body.output_config?.effort);
  const effort = effortRaw && EFFORTS.has(effortRaw as Effort) ? (effortRaw as Effort) : undefined;
  const reasoningEnabled =
    thinkingType === "disabled" ? false
    : thinkingType === "adaptive" || thinkingType === "enabled" ? true
    : undefined;

  const reasoningOn =
    reasoningEnabled === true ||
    (reasoningEnabled !== false && (effort !== undefined || model.caps.reasoningDefault === "on"));

  let adjustedMaxTokens: number | null = null;
  if (options.reasoningBudgetGuard && reasoningOn) {
    const floor = Math.min(model.maxOutput, model.caps.reasoningBudgetFloor ?? REASONING_BUDGET_FLOOR);
    if (maxTokens < floor) {
      adjustedMaxTokens = floor;
      maxTokens = floor;
    }
  }

  const temperature = asNumber(body.temperature);
  const topP = asNumber(body.top_p);
  const topK = asNumber(body.top_k);
  const sampling: Partial<Pick<CompletionRequest, "temperature" | "topP" | "topK">> = {};
  if (model.caps.samplingParams) {
    if (temperature != null) sampling.temperature = temperature;
    if (topP != null) sampling.topP = topP;
    if (topK != null) sampling.topK = topK;
  } else {
    if (temperature != null) droppedParams.push("temperature");
    if (topP != null) droppedParams.push("top_p");
    if (topK != null) droppedParams.push("top_k");
  }

  const stop = Array.isArray(body.stop_sequences)
    ? (body.stop_sequences as unknown[]).filter((s): s is string => typeof s === "string")
    : undefined;

  const clampedEffort =
    effort && model.caps.effort.includes(effort) ? effort
    : effort && model.caps.effort.length > 0 ? model.caps.effort[model.caps.effort.length - 1]
    : undefined;
  if (effort && clampedEffort !== effort) droppedParams.push(`effort=${effort}`);

  const tools = normalizeTools(body.tools);
  const toolChoice = normalizeToolChoice(body.tool_choice);
  const responseFormat = normalizeResponseFormat(body.output_config?.format);

  const request: CompletionRequest = {
    model,
    system: flattenSystem(body.system),
    messages: normalizeMessages(body.messages),
    maxTokens,
    ...sampling,
    ...(stop && stop.length > 0 ? { stop } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(clampedEffort ? { effort: clampedEffort } : {}),
    ...(reasoningEnabled !== undefined ? { reasoningEnabled } : {}),
    stream: body.stream === true,
    signal: options.signal,
    requestId: options.requestId,
  };

  return { request, droppedParams, adjustedMaxTokens, pinnedProvider, availableProviders, substitutedFor };
}
