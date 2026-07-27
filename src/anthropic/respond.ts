/**
 * Internal CompletionResult -> Anthropic Messages response, including SSE.
 *
 * Claude Code and Cline parse this stream strictly: they expect the exact event
 * sequence and the block index bookkeeping to line up, so the streaming path
 * here mirrors Anthropic's ordering rather than approximating it.
 *
 *   message_start
 *   (content_block_start, content_block_delta*, content_block_stop)*
 *   message_delta        <- carries stop_reason and output token count
 *   message_stop
 */

import type { ModelEntry } from "../catalog/models.ts";
import type { CompletionResult, FinishReason, TokenUsage, ToolCall } from "../backends/types.ts";

export interface AnthropicRespondContext {
  id: string;
  model: ModelEntry;
  droppedParams?: string[];
  adjustedMaxTokens?: number | null;
  pinnedProvider?: boolean;
  availableProviders?: string[];
  /** Requested model that could not be served, when a default was used instead. */
  substitutedFor?: string | undefined;
}

type AnthropicStopReason = "end_turn" | "max_tokens" | "tool_use" | "stop_sequence" | "refusal";

function toStopReason(finish: FinishReason): AnthropicStopReason {
  switch (finish) {
    case "length": return "max_tokens";
    case "tool_calls": return "tool_use";
    case "content_filter": return "refusal";
    default: return "end_turn";
  }
}

/** Anthropic splits prompt tokens across three fields; ours is an inclusive total. */
function usageBlock(usage: TokenUsage): Record<string, number> {
  const cacheRead = usage.cachedTokens;
  const cacheWrite = usage.cacheWriteTokens;
  return {
    input_tokens: Math.max(0, usage.promptTokens - cacheRead - cacheWrite),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: usage.completionTokens,
  };
}

function contentBlocks(text: string, toolCalls: ToolCall[]): unknown[] {
  const blocks: unknown[] = [];
  if (text.length > 0) blocks.push({ type: "text", text });
  for (const call of toolCalls) {
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
  }
  return blocks;
}

export function buildAnthropicResponse(
  result: CompletionResult,
  context: AnthropicRespondContext,
): Record<string, unknown> {
  const extension: Record<string, unknown> = {
    backend: context.model.backend,
    upstream_model: result.upstreamModel,
    provider_pinned: context.pinnedProvider ?? false,
  };
  if (result.structuredOutputMode && result.structuredOutputMode !== "none") {
    extension["structured_output_mode"] = result.structuredOutputMode;
  }
  if (context.droppedParams?.length) extension["dropped_params"] = context.droppedParams;
  if (context.substitutedFor) {
    extension["substituted_for"] = context.substitutedFor;
    extension["substituted_reason"] = "requested model is not available; served on the default model";
  }
  if (context.adjustedMaxTokens != null) extension["adjusted_max_tokens"] = context.adjustedMaxTokens;
  if (context.availableProviders && context.availableProviders.length > 1) {
    extension["available_providers"] = context.availableProviders;
  }

  return {
    id: context.id,
    type: "message",
    role: "assistant",
    model: context.model.id,
    content: contentBlocks(result.text, result.toolCalls),
    stop_reason: toStopReason(result.finishReason),
    stop_sequence: null,
    usage: usageBlock(result.usage),
    sublet: extension,
  };
}

// ------------------------------------------------------------------ streaming

/**
 * Assembles the Anthropic SSE event sequence.
 *
 * Stateful because Anthropic indexes content blocks and requires each to be
 * opened and closed in order — text first, then one block per tool call. The
 * caller feeds deltas in arrival order and this emits well-formed events.
 */
export class AnthropicStreamAssembler {
  private nextIndex = 0;
  private textOpen = false;
  /** Maps a backend's tool-call index to the Anthropic content-block index. */
  private readonly toolBlocks = new Map<number, number>();

  constructor(private readonly context: AnthropicRespondContext) {}

  private event(type: string, payload: Record<string, unknown>): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
  }

  start(usage: TokenUsage): string {
    return this.event("message_start", {
      message: {
        id: this.context.id,
        type: "message",
        role: "assistant",
        model: this.context.model.id,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: usageBlock(usage),
      },
    });
  }

  text(delta: string): string {
    let out = "";
    if (!this.textOpen) {
      out += this.event("content_block_start", {
        index: this.nextIndex,
        content_block: { type: "text", text: "" },
      });
      this.textOpen = true;
    }
    out += this.event("content_block_delta", {
      index: this.nextIndex,
      delta: { type: "text_delta", text: delta },
    });
    return out;
  }

  toolCall(index: number, id?: string, name?: string, argumentsDelta?: string): string {
    let out = "";
    let blockIndex = this.toolBlocks.get(index);

    if (blockIndex === undefined) {
      // Close the text block before opening a tool block — Anthropic's stream
      // never interleaves them.
      if (this.textOpen) {
        out += this.event("content_block_stop", { index: this.nextIndex });
        this.textOpen = false;
        this.nextIndex += 1;
      }
      blockIndex = this.nextIndex;
      this.toolBlocks.set(index, blockIndex);
      this.nextIndex += 1;
      out += this.event("content_block_start", {
        index: blockIndex,
        content_block: { type: "tool_use", id: id ?? `call_${index}`, name: name ?? "", input: {} },
      });
    }
    if (argumentsDelta) {
      out += this.event("content_block_delta", {
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: argumentsDelta },
      });
    }
    return out;
  }

  finish(finishReason: FinishReason, usage: TokenUsage): string {
    let out = "";
    if (this.textOpen) {
      out += this.event("content_block_stop", { index: this.nextIndex });
      this.textOpen = false;
    }
    for (const blockIndex of this.toolBlocks.values()) {
      out += this.event("content_block_stop", { index: blockIndex });
    }
    // The full usage block, not just output tokens.
    //
    // `message_start` has to go out before any content and therefore before the
    // backend has told us the prompt size, so it advertises zero. Sending only
    // `output_tokens` here left that zero standing for the whole turn: an
    // Anthropic-dialect streaming client saw no input tokens, and any spend cap
    // computed from them saw a free request. Anthropic's own `message_delta`
    // carries `output_tokens`; adding the input fields is a superset, and a
    // client that reads only what it expects is unaffected.
    out += this.event("message_delta", {
      delta: { stop_reason: toStopReason(finishReason), stop_sequence: null },
      usage: usageBlock(usage),
    });
    out += this.event("message_stop", {});
    return out;
  }

  /** Mid-stream failure. Anthropic clients understand a typed `error` event. */
  error(type: string, message: string): string {
    return this.event("error", { error: { type, message } });
  }
}

/**
 * Anthropic-shaped `/v1/models`.
 *
 * Served when a client identifies as an Anthropic one; the same path returns the
 * OpenRouter shape otherwise. Claude Code calls this at startup and rejects a
 * response that isn't in its dialect.
 */
export function anthropicModelsResponse(models: readonly ModelEntry[]): Record<string, unknown> {
  const data = models.map((model) => ({
    type: "model",
    id: model.id,
    display_name: model.displayName,
    created_at: "2026-01-01T00:00:00Z",
  }));
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
  };
}

/** Anthropic's error envelope, which differs from OpenAI's. */
export function anthropicErrorEnvelope(type: string, message: string): Record<string, unknown> {
  return { type: "error", error: { type, message } };
}

/** Map our HTTP status onto Anthropic's error `type` vocabulary. */
export function anthropicErrorType(status: number): string {
  switch (status) {
    case 400: return "invalid_request_error";
    case 401: return "authentication_error";
    case 403: return "permission_error";
    case 404: return "not_found_error";
    case 413: return "request_too_large";
    case 429: return "rate_limit_error";
    case 402: return "billing_error";
    case 500: return "api_error";
    default: return status >= 500 ? "overloaded_error" : "invalid_request_error";
  }
}
