/**
 * The one interface every backend implements.
 *
 * Requests arrive in three dialects (OpenAI chat, OpenRouter, Anthropic
 * Messages) and leave in four (Anthropic Messages, OpenAI chat, OpenAI
 * Responses, OpenRouter passthrough). Normalising to a single internal shape in
 * the middle keeps that a 3+4 problem instead of a 3x4 one.
 *
 * Backends never choose HTTP status codes and never compute cost. They throw
 * ProxyError and report raw token counts; `errors.ts` owns status and
 * `openai/respond.ts` owns money.
 */

import type { ModelEntry } from "../catalog/models.ts";

export type BackendId = "claude-max" | "zai" | "grok" | "codex" | "openrouter";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// ------------------------------------------------------------------ messages

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** Either a data: URL or an https: URL. Backends that can't take one convert or reject. */
  url: string;
  mediaType?: string;
}

export type ContentPart = TextPart | ImagePart;

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed arguments. Kept as an object internally; serialised per dialect. */
  arguments: Record<string, unknown>;
}

export interface NormalizedMessage {
  role: "user" | "assistant" | "tool";
  content: ContentPart[];
  /** Present on assistant turns that invoked tools. */
  toolCalls?: ToolCall[];
  /** Present on `role: "tool"` turns, linking back to the call. */
  toolCallId?: string;
  /** Marks a tool result as an error, where the dialect supports it. */
  isError?: boolean;
}

export interface NormalizedTool {
  name: string;
  description: string;
  /** JSON Schema for the tool's parameters. */
  parameters: Record<string, unknown>;
}

export type ToolChoice =
  | { type: "auto" }
  | { type: "none" }
  | { type: "required" }
  | { type: "tool"; name: string };

export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name: string; strict: boolean; schema: Record<string, unknown> };

// ------------------------------------------------------------------- request

export interface CompletionRequest {
  /** Resolved catalog entry — never a raw model string. */
  model: ModelEntry;
  /** Flattened system prompt, or null. Dialects that use system blocks rebuild them. */
  system: string | null;
  messages: NormalizedMessage[];
  /** Always set: normalisation applies the model's default when the client omits it. */
  maxTokens: number;
  /** Only forwarded when `model.caps.samplingParams` allows it. */
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  seed?: number;
  responseFormat?: ResponseFormat;
  tools?: NormalizedTool[];
  toolChoice?: ToolChoice;
  /** Client-requested reasoning depth. Absent means "client did not ask". */
  effort?: Effort;
  /** Explicit client request to enable/disable reasoning, overriding model default. */
  reasoningEnabled?: boolean;
  stream: boolean;
  signal: AbortSignal;
  /** Opaque per-request id used for logging correlation. Never sent upstream. */
  requestId: string;
}

// ------------------------------------------------------------------ response

export interface TokenUsage {
  /** Inclusive of cache reads and cache writes — clients compute uncached = prompt - cached. */
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export const emptyUsage = (): TokenUsage => ({
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

export interface CompletionResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage: TokenUsage;
  /** The upstream model string, which may be more specific than the requested slug. */
  upstreamModel: string;
  /**
   * Which structured-output mechanism actually ran. Surfaced in logs and in the
   * `sublet` response extension so a caller can tell an enforced result from
   * a best-effort one.
   */
  structuredOutputMode?: "strict" | "tool" | "advisory" | "none";
}

// -------------------------------------------------------------------- stream

export type CompletionDelta =
  | { type: "text"; text: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "finish"; finishReason: FinishReason; usage: TokenUsage; upstreamModel: string };

// ------------------------------------------------------------------- backend

export interface Backend {
  readonly id: BackendId;
  /** Human label used in error messages. */
  readonly label: string;
  complete(request: CompletionRequest): Promise<CompletionResult>;
  stream(request: CompletionRequest): AsyncIterable<CompletionDelta>;
  /** Cheap liveness/credential check for `sublet doctor`. */
  health(): Promise<{ ok: boolean; detail: string }>;
}
