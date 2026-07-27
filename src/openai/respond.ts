/**
 * Internal CompletionResult -> OpenAI/OpenRouter response.
 *
 * This is the only place cost is computed. Backends report raw token counts and
 * never see prices, so a pricing change is one edit and can't drift per backend.
 */

import { computeCost, type PricingMode } from "../catalog/pricing.ts";
import type { ModelEntry } from "../catalog/models.ts";
import type { CompletionResult, TokenUsage, ToolCall } from "../backends/types.ts";
import type { OpenAIChatChunk, OpenAIChatResponse, OpenAIUsage } from "./types.ts";

export function buildUsage(model: ModelEntry, usage: TokenUsage, mode: PricingMode): OpenAIUsage {
  const cost = computeCost(model, usage, mode);
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.promptTokens + usage.completionTokens,
    // Consumers compute uncached = prompt_tokens - cached_tokens, so
    // prompt_tokens must stay inclusive of cache reads or that goes negative.
    prompt_tokens_details: { cached_tokens: usage.cachedTokens },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    cost: Number(cost.totalUsd.toFixed(10)),
  };
}

function toolCallsWire(calls: ToolCall[]): OpenAIChatResponse["choices"][number]["message"]["tool_calls"] {
  if (calls.length === 0) return undefined;
  return calls.map((call) => ({
    id: call.id,
    type: "function" as const,
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  }));
}

export interface RespondContext {
  id: string;
  created: number;
  model: ModelEntry;
  pricingMode: PricingMode;
  /** Diagnostics echoed under the namespaced extension. */
  droppedParams?: string[];
  adjustedMaxTokens?: number | null;
  /** Whether the caller pinned the provider, and which others could have served it. */
  pinnedProvider?: boolean;
  availableProviders?: string[];
  /** Requested model that could not be served, when a default was used instead. */
  substitutedFor?: string | undefined;
}

export function buildChatResponse(
  result: CompletionResult,
  context: RespondContext,
): OpenAIChatResponse {
  const toolCalls = toolCallsWire(result.toolCalls);

  const extension: Record<string, unknown> = {
    backend: context.model.backend,
    upstream_model: result.upstreamModel,
    // Which route ran, and what else was possible. Without this a caller cannot
    // tell a subscription-backed answer from a metered one.
    provider_pinned: context.pinnedProvider ?? false,
    ...(context.availableProviders && context.availableProviders.length > 1
      ? { available_providers: context.availableProviders }
      : {}),
  };
  if (result.structuredOutputMode && result.structuredOutputMode !== "none") {
    extension["structured_output_mode"] = result.structuredOutputMode;
  }
  // Tell the caller what we changed about their request. Without this, a
  // stripped `temperature` or a raised `max_tokens` is invisible and looks like
  // the model ignoring them.
  if (context.droppedParams && context.droppedParams.length > 0) {
    extension["dropped_params"] = context.droppedParams;
  }
  if (context.substitutedFor) {
    extension["substituted_for"] = context.substitutedFor;
    extension["substituted_reason"] = "requested model is not available; served on the default model";
  }
  if (context.adjustedMaxTokens != null) {
    extension["adjusted_max_tokens"] = context.adjustedMaxTokens;
    extension["adjusted_max_tokens_reason"] = "reasoning shares the output budget on this model";
  }

  return {
    id: context.id,
    object: "chat.completion",
    created: context.created,
    model: context.model.id,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: result.text.length > 0 ? result.text : null,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: result.finishReason,
      native_finish_reason: result.finishReason,
    }],
    usage: buildUsage(context.model, result.usage, context.pricingMode),
    sublet: extension,
  };
}

// ------------------------------------------------------------------ streaming

export function chunkOpen(context: RespondContext): OpenAIChatChunk {
  return {
    id: context.id,
    object: "chat.completion.chunk",
    created: context.created,
    model: context.model.id,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  };
}

export function chunkText(context: RespondContext, text: string): OpenAIChatChunk {
  return {
    id: context.id,
    object: "chat.completion.chunk",
    created: context.created,
    model: context.model.id,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  };
}

export function chunkToolCall(
  context: RespondContext,
  index: number,
  id: string | undefined,
  name: string | undefined,
  argumentsDelta: string | undefined,
): OpenAIChatChunk {
  const fn: { name?: string; arguments?: string } = {};
  if (name !== undefined) fn.name = name;
  if (argumentsDelta !== undefined) fn.arguments = argumentsDelta;
  return {
    id: context.id,
    object: "chat.completion.chunk",
    created: context.created,
    model: context.model.id,
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index,
          ...(id !== undefined ? { id, type: "function" as const } : {}),
          ...(Object.keys(fn).length > 0 ? { function: fn } : {}),
        }],
      },
      finish_reason: null,
    }],
  };
}

export function chunkFinal(
  context: RespondContext,
  finishReason: string,
): OpenAIChatChunk {
  return {
    id: context.id,
    object: "chat.completion.chunk",
    created: context.created,
    model: context.model.id,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
}

/**
 * The usage-only chunk that follows the final one.
 *
 * OpenAI delivers usage in a separate trailing chunk with an **empty** `choices`
 * array when `stream_options.include_usage` is set, and clients written against
 * that read usage only from a chunk shaped that way. Attaching it to the chunk
 * that carries `finish_reason` — as this did — means a strict client sees no
 * usage at all, so a spend cap computed from a stream had nothing to count.
 */
export function chunkUsage(context: RespondContext, usage: TokenUsage): OpenAIChatChunk {
  return {
    id: context.id,
    object: "chat.completion.chunk",
    created: context.created,
    model: context.model.id,
    choices: [],
    usage: buildUsage(context.model, usage, context.pricingMode),
  };
}

// ------------------------------------------------------------------- helpers

const FENCE = /^\s*```(?:json|JSON)?\s*\n?([\s\S]*?)\n?\s*```\s*$/;

/**
 * Strip a markdown code fence from a model's JSON reply.
 *
 * Backends whose `response_format` support is advisory rather than enforced
 * (z.ai, measured) happily return ```` ```json\n{...}\n``` ````. A client that
 * asked for JSON and calls `JSON.parse` on that fails through no fault of its
 * own, so unwrap before returning — but only when the caller actually asked for
 * JSON, so we never mangle a legitimate fenced code block in prose.
 */
export function stripJsonFence(text: string): string {
  const match = FENCE.exec(text);
  if (!match?.[1]) return text;
  const inner = match[1].trim();
  if (!inner.startsWith("{") && !inner.startsWith("[")) return text;
  try {
    JSON.parse(inner);
    return inner;
  } catch {
    return text;
  }
}
