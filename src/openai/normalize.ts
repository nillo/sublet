/**
 * OpenAI/OpenRouter request -> internal CompletionRequest.
 *
 * This is where capability differences get absorbed. Two behaviours here are
 * not obvious and both were driven by measurement:
 *
 *  - Sampling params are dropped for models that reject them. Silently. A
 *    client that sends `temperature: 0.2` to Opus 5 gets a 400 from Anthropic
 *    ("`temperature` is deprecated for this model"), and there is nothing the
 *    client can do about it — the parameter is meaningless for that model, not
 *    wrong. Erroring would break every OpenAI-compatible app that sets a
 *    default temperature, which is most of them.
 *
 *  - The output budget gets a floor when reasoning is on. Reasoning tokens are
 *    charged against the same `max_tokens` ceiling as visible output on every
 *    backend probed, with no warning: GLM-5.2 answered "Reply with exactly: OK"
 *    using 24 reasoning tokens of a 27-token completion, and at `max_tokens: 32`
 *    returned HTTP 200 with *empty content*. A client asking for 128 tokens of
 *    JSON has no idea it needs to ask for 600.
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
import type { OpenAIChatRequest, OpenAIRequestMessage, OpenAIToolDefinition } from "./types.ts";

const EFFORTS = new Set<Effort>(["low", "medium", "high", "xhigh", "max"]);

/** Default when a client omits max_tokens. Generous, but bounded by the model. */
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Minimum effective output budget when reasoning is active.
 *
 * This is a floor, not a multiplier: a caller who already asked for a generous
 * budget gets exactly what they asked for. Only a budget small enough to be
 * consumed entirely by thinking is raised.
 *
 * 1024 comes from the measured worst case — GLM-4.6 spent 130 reasoning tokens
 * before its first visible token, and at max_tokens 32 GLM-5.2 returned HTTP
 * 200 with empty content.
 */
const REASONING_BUDGET_FLOOR = 1024;

export interface NormalizeOptions {
  requestId: string;
  signal: AbortSignal;
  /**
   * When true, the effective max_tokens is raised to leave room for reasoning.
   * Disable to pass the client's number through verbatim.
   */
  reasoningBudgetGuard: boolean;
  /** Serve uncatalogued models metered via OpenRouter. Off => reject instead. */
  meteredFallback?: boolean;
  /** Whether the OpenRouter backend has a usable credential. */
  meteredAvailable?: boolean;
  /**
   * Model used when the client sends none and as the opt-in substitution target.
   */
  defaultModel?: string;
  /** Replace an explicitly unknown model with `defaultModel`. Off by default. */
  substituteUnknownModels?: boolean;
  /** Provider pinned by the `x-sublet-provider` header, if any. */
  headerProvider?: string | undefined;
  /** Emits the `route` decision event. Omit to resolve without logging. */
  log?: Logger | undefined;
}

/**
 * Read a provider preference out of the request.
 *
 * Precedence: the `x-sublet-provider` header, then OpenRouter's `provider`
 * field. The header wins because it is the only channel available to a caller
 * who cannot alter the request body (a proxy in front of a proxy, a fixed SDK).
 * A `provider:model` prefix on the model string outranks both, and is handled
 * during route resolution — that is the only channel available to the many apps
 * that expose a model text box and nothing else.
 */
function providerPreference(
  body: OpenAIChatRequest,
  headerProvider: string | undefined,
): SourcedPreference {
  const order: BackendId[] = [];
  // Remembers which channel contributed each backend, so a route log can say
  // whether the header or the body is what actually steered the request.
  const sources = new Map<BackendId, RoutePin>();
  let allowFallbacks = true;

  if (headerProvider) {
    for (const name of headerProvider.split(",")) {
      const backend = normalizeBackendName(name);
      if (backend && !order.includes(backend)) {
        order.push(backend);
        sources.set(backend, "providerHeader");
      }
    }
  }

  // OpenRouter's routing block. Clients already send this, so honouring it is
  // free compatibility rather than a bespoke extension.
  const provider = body.provider;
  if (provider && typeof provider === "object") {
    const raw = (provider as { order?: unknown; only?: unknown; allow_fallbacks?: unknown });
    const listed = Array.isArray(raw.order) ? raw.order : Array.isArray(raw.only) ? raw.only : [];
    for (const name of listed) {
      if (typeof name !== "string") continue;
      const backend = normalizeBackendName(name);
      if (backend && !order.includes(backend)) {
        order.push(backend);
        sources.set(backend, "providerBody");
      }
    }
    // `only` is an exclusive list; so is an explicit allow_fallbacks:false.
    if (raw.allow_fallbacks === false || Array.isArray(raw.only)) allowFallbacks = false;
  }

  return { order, sources, allowFallbacks };
}

export interface NormalizeResult {
  request: CompletionRequest;
  /** Parameters dropped because the model rejects them. Surfaced in logs and the response extension. */
  droppedParams: string[];
  /** Effective max_tokens after the reasoning floor, when it differed from the request. */
  adjustedMaxTokens: number | null;
  /** True when the caller pinned the provider rather than taking the default. */
  pinnedProvider: boolean;
  /** Every backend that could have served this model. */
  availableProviders: BackendId[];
  /** Set when the requested model was unservable and the default was used instead. */
  substitutedFor?: string | undefined;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Flatten OpenAI's string-or-parts content into our part array. */
function contentParts(content: OpenAIRequestMessage["content"]): ContentPart[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: ContentPart[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "image_url" && part.image_url?.url) {
      parts.push({ type: "image", url: part.image_url.url });
    }
  }
  return parts;
}

function parseToolArguments(raw: string, toolName: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    // A malformed arguments string is the model's fault, not the caller's, and
    // it is recoverable context for the next turn — keep it rather than 400.
    return { __unparsed_arguments: raw, __tool: toolName };
  }
}

function normalizeMessages(raw: unknown): { system: string | null; messages: NormalizedMessage[] } {
  if (!Array.isArray(raw)) throw badRequest("`messages` must be an array", "invalid_messages");

  const systemChunks: string[] = [];
  const messages: NormalizedMessage[] = [];

  for (const entry of raw as OpenAIRequestMessage[]) {
    if (!entry || typeof entry !== "object") continue;
    const role = entry.role;

    // `developer` is OpenAI's newer name for a system turn.
    if (role === "system" || role === "developer") {
      const text = contentParts(entry.content).filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("\n");
      if (text) systemChunks.push(text);
      continue;
    }

    if (role === "tool") {
      const text = contentParts(entry.content).filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("\n");
      messages.push({
        role: "tool",
        content: [{ type: "text", text }],
        ...(entry.tool_call_id ? { toolCallId: entry.tool_call_id } : {}),
      });
      continue;
    }

    if (role === "assistant") {
      const toolCalls: ToolCall[] = (entry.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: parseToolArguments(call.function.arguments ?? "", call.function.name),
      }));
      messages.push({
        role: "assistant",
        content: contentParts(entry.content),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      continue;
    }

    if (role === "user") {
      messages.push({ role: "user", content: contentParts(entry.content) });
      continue;
    }
    // Unknown role: ignore rather than reject. Forward compatibility beats strictness here.
  }

  if (messages.length === 0) {
    throw badRequest("`messages` must contain at least one user or assistant turn", "empty_messages");
  }
  return { system: systemChunks.length > 0 ? systemChunks.join("\n\n") : null, messages };
}

function normalizeResponseFormat(raw: unknown): ResponseFormat | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const format = raw as { type?: unknown; json_schema?: unknown };
  if (format.type === "text") return { type: "text" };
  if (format.type === "json_object") return { type: "json_object" };
  if (format.type !== "json_schema") return undefined;

  const spec = format.json_schema as { name?: unknown; schema?: unknown; strict?: unknown } | undefined;
  if (!spec || typeof spec !== "object" || !spec.schema || typeof spec.schema !== "object") {
    throw badRequest(
      "`response_format.json_schema.schema` is required when type is json_schema",
      "invalid_response_format",
    );
  }
  return {
    type: "json_schema",
    name: asString(spec.name) ?? "response",
    strict: spec.strict !== false,
    schema: spec.schema as Record<string, unknown>,
  };
}

function normalizeTools(raw: unknown): NormalizedTool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: NormalizedTool[] = [];
  for (const entry of raw as OpenAIToolDefinition[]) {
    const fn = entry?.function;
    if (!fn?.name) continue;
    tools.push({
      name: fn.name,
      description: fn.description ?? "",
      parameters: fn.parameters ?? { type: "object", properties: {} },
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function normalizeToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === "auto") return { type: "auto" };
  if (raw === "none") return { type: "none" };
  if (raw === "required" || raw === "any") return { type: "required" };
  if (raw && typeof raw === "object") {
    const choice = raw as { type?: unknown; function?: { name?: unknown }; name?: unknown };
    const name = asString(choice.function?.name) ?? asString(choice.name);
    if (name) return { type: "tool", name };
    if (choice.type === "any") return { type: "required" };
  }
  return undefined;
}

function normalizeEffort(body: OpenAIChatRequest): Effort | undefined {
  const flat = asString(body.reasoning_effort);
  if (flat && EFFORTS.has(flat as Effort)) return flat as Effort;
  const nested = body.reasoning?.effort;
  if (nested && EFFORTS.has(nested)) return nested;
  return undefined;
}

export function normalizeChatRequest(
  body: OpenAIChatRequest,
  options: NormalizeOptions,
): NormalizeResult {
  // A missing model is not an error: fall back to the configured default so a
  // client that never sets one still works.
  const provided = asString(body.model);
  const modelName = provided ?? options.defaultModel ?? null;
  if (!modelName) throw badRequest("`model` is required", "missing_model");

  const preference = providerPreference(body, options.headerProvider);
  let model: ModelEntry;
  let pinnedProvider: boolean;
  let availableProviders: BackendId[];
  let substitutedFor: string | undefined;
  try {
    const route = resolveAndLogRoute(options.log ?? nullLogger, {
      input: modelName,
      modelProvided: provided != null,
      preference,
      allowMeteredFallback: options.meteredFallback !== false,
      meteredAvailable: options.meteredAvailable !== false,
      defaultModel: options.substituteUnknownModels ? options.defaultModel : undefined,
      dialect: "openai",
      requestId: options.requestId,
    });
    model = route.model;
    pinnedProvider = route.pinned;
    availableProviders = route.available;
    if (route.substitutedFor) substitutedFor = route.substitutedFor;
  } catch (error) {
    if (error instanceof UnknownModelError) throw badRequest(error.message, "model_not_found");
    // The model exists but not on the requested provider — that is a routing
    // miss, not a malformed request, so 404 reads more truthfully than 400.
    if (error instanceof UnroutableModelError) throw notFound(error.message, "model_not_available_on_provider");
    throw error;
  }

  const { system, messages } = normalizeMessages(body.messages);
  const droppedParams: string[] = [];

  // ---- output budget -----------------------------------------------------
  const requestedMax =
    asFiniteNumber(body.max_tokens) ?? asFiniteNumber(body.max_completion_tokens) ?? DEFAULT_MAX_TOKENS;
  let maxTokens = Math.max(1, Math.min(Math.floor(requestedMax), model.maxOutput));

  const effort = normalizeEffort(body);
  const explicitlyEnabled = body.reasoning?.enabled;
  const reasoningOn =
    explicitlyEnabled === true ||
    (explicitlyEnabled !== false && (effort !== undefined || model.caps.reasoningDefault === "on"));

  let adjustedMaxTokens: number | null = null;
  if (options.reasoningBudgetGuard && reasoningOn) {
    const floor = Math.min(model.maxOutput, model.caps.reasoningBudgetFloor ?? REASONING_BUDGET_FLOOR);
    if (maxTokens < floor) {
      adjustedMaxTokens = floor;
      maxTokens = floor;
    }
  }

  // ---- sampling params ---------------------------------------------------
  const temperature = asFiniteNumber(body.temperature);
  const topP = asFiniteNumber(body.top_p);
  const topK = asFiniteNumber(body.top_k);
  const seed = asFiniteNumber(body.seed);

  const sampling: Partial<Pick<CompletionRequest, "temperature" | "topP" | "topK" | "seed">> = {};
  if (model.caps.samplingParams) {
    if (temperature != null) sampling.temperature = temperature;
    if (topP != null) sampling.topP = topP;
    if (topK != null) sampling.topK = topK;
    if (seed != null) sampling.seed = seed;
  } else {
    if (temperature != null) droppedParams.push("temperature");
    if (topP != null) droppedParams.push("top_p");
    if (topK != null) droppedParams.push("top_k");
    if (seed != null) droppedParams.push("seed");
  }

  const stop = Array.isArray(body.stop)
    ? (body.stop as unknown[]).filter((s): s is string => typeof s === "string")
    : typeof body.stop === "string" ? [body.stop] : undefined;

  const responseFormat = normalizeResponseFormat(body.response_format);
  const tools = normalizeTools(body.tools);
  const toolChoice = normalizeToolChoice(body.tool_choice);

  const clampedEffort =
    effort && model.caps.effort.includes(effort)
      ? effort
      : effort && model.caps.effort.length > 0
        // Requested a level this model doesn't have — clamp to its strongest
        // rather than dropping the intent entirely.
        ? model.caps.effort[model.caps.effort.length - 1]
        : undefined;
  if (effort && clampedEffort !== effort) droppedParams.push(`reasoning.effort=${effort}`);

  const request: CompletionRequest = {
    model,
    system,
    messages,
    maxTokens,
    ...sampling,
    ...(stop && stop.length > 0 ? { stop } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(clampedEffort ? { effort: clampedEffort } : {}),
    ...(explicitlyEnabled !== undefined ? { reasoningEnabled: explicitlyEnabled } : {}),
    stream: body.stream === true,
    signal: options.signal,
    requestId: options.requestId,
  };

  return { request, droppedParams, adjustedMaxTokens, pinnedProvider, availableProviders, substitutedFor };
}
