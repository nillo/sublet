/**
 * Cost accounting and the OpenRouter `/models` emitter.
 *
 * Real marginal cost on a flat-fee subscription is zero. We report list prices
 * anyway, for two reasons that both turned out to matter:
 *
 *  1. Clients use price to enforce their own spend caps. A caller that
 *     pre-flights `estimatedTokens x price` against a budget gets a ceiling of
 *     zero if we report zero — which silently disables their runaway-loop
 *     circuit breaker. That is a safety regression, not a saving.
 *  2. "What would this have cost metered?" is the question that justifies the
 *     proxy existing. Reporting zero destroys the answer.
 *
 * `SUBLET_PRICING=zero` is available for deliberately uncapped runs and says
 * so in the README.
 */

import type { ModelEntry } from "./models.ts";
import { MODELS, providersFor } from "./models.ts";
import { evidenceVerifiedAt } from "./evidence.ts";
import type { TokenUsage } from "../backends/types.ts";

export type PricingMode = "list" | "zero";

/**
 * Format a per-token price as a decimal string.
 *
 * OpenRouter emits per-token decimal strings and never exponent notation.
 * `(0.673 / 1e6).toString()` yields "6.73e-7", which a consumer doing string
 * comparison or a strict decimal parse will mishandle — so fixed notation is
 * enforced and asserted in the tests.
 */
export function perTokenString(perMTok: number): string {
  if (!Number.isFinite(perMTok) || perMTok <= 0) return "0";
  const perToken = perMTok / 1_000_000;
  // 12dp covers sub-cent-per-MTok models without losing precision.
  const fixed = perToken.toFixed(12);
  const trimmed = fixed.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" || trimmed === "-" ? "0" : trimmed;
}

export interface CostBreakdown {
  /** Total USD for this request. */
  totalUsd: number;
  promptUsd: number;
  completionUsd: number;
  /** What the same call would have cost with no cache hits — for reporting savings. */
  uncachedEquivalentUsd: number;
}

export function computeCost(
  model: ModelEntry,
  usage: TokenUsage,
  mode: PricingMode,
): CostBreakdown {
  if (mode === "zero") {
    return { totalUsd: 0, promptUsd: 0, completionUsd: 0, uncachedEquivalentUsd: 0 };
  }
  const { pricing } = model;
  const perPromptToken = pricing.promptPerMTok / 1_000_000;
  const perCompletionToken = pricing.completionPerMTok / 1_000_000;

  // promptTokens is inclusive of cached reads and cache writes; price each
  // slice at its own rate and the plain remainder at full rate.
  const cached = Math.max(0, usage.cachedTokens);
  const written = Math.max(0, usage.cacheWriteTokens);
  const fresh = Math.max(0, usage.promptTokens - cached - written);

  const promptUsd =
    fresh * perPromptToken +
    cached * perPromptToken * pricing.cacheReadMultiplier +
    written * perPromptToken * pricing.cacheWriteMultiplier;
  const completionUsd = usage.completionTokens * perCompletionToken;

  return {
    totalUsd: promptUsd + completionUsd + pricing.requestUsd,
    promptUsd,
    completionUsd,
    uncachedEquivalentUsd:
      usage.promptTokens * perPromptToken + completionUsd + pricing.requestUsd,
  };
}

// ------------------------------------------------------- /models emitter

/**
 * Build one OpenRouter-shaped model entry.
 *
 * Shape mirrors the live `openrouter.ai/api/v1/models` response so that model
 * pickers and cost estimators in third-party apps work unmodified. Two
 * deliberate choices:
 *
 *  - `pricing.request` and `pricing.image` are always emitted, even as "0".
 *    OpenRouter omits them on some entries, and at least one real consumer
 *    reads `pricing.request` unguarded and throws on undefined.
 *  - `supported_parameters` is honest per backend rather than copied wholesale.
 *    It is how clients decide whether to send `temperature` at all, so listing
 *    a parameter we strip would be worse than omitting it.
 */
export function toOpenRouterModel(model: ModelEntry, mode: PricingMode): Record<string, unknown> {
  const price = (perMTok: number) => (mode === "zero" ? "0" : perTokenString(perMTok));
  const { caps, pricing } = model;

  const supported: string[] = ["max_tokens", "stop"];
  if (caps.samplingParams) supported.push("temperature", "top_p", "top_k", "seed");
  if (caps.tools) supported.push("tools", "tool_choice");
  if (caps.jsonSchema !== "none") {
    supported.push("response_format");
    if (caps.jsonSchema === "strict") supported.push("structured_outputs");
  }
  if (caps.effort.length > 0) supported.push("reasoning", "reasoning_effort", "include_reasoning");

  return {
    id: model.id,
    canonical_slug: model.id,
    hugging_face_id: null,
    name: model.displayName,
    created: 0,
    description: model.description,
    context_length: model.contextLength,
    architecture: {
      modality: caps.vision ? "text+image->text" : "text->text",
      input_modalities: caps.vision ? ["text", "image"] : ["text"],
      output_modalities: ["text"],
      tokenizer: "Other",
      instruct_type: null,
    },
    pricing: {
      prompt: price(pricing.promptPerMTok),
      completion: price(pricing.completionPerMTok),
      request: mode === "zero" ? "0" : perTokenString(pricing.requestUsd * 1_000_000),
      image: "0",
      web_search: "0",
      internal_reasoning: "0",
      input_cache_read: price(pricing.promptPerMTok * pricing.cacheReadMultiplier),
      input_cache_write: price(pricing.promptPerMTok * pricing.cacheWriteMultiplier),
    },
    top_provider: {
      context_length: model.contextLength,
      max_completion_tokens: model.maxOutput,
      is_moderated: false,
    },
    per_request_limits: null,
    supported_parameters: supported,
    default_parameters: {
      temperature: null, top_p: null, top_k: null,
      frequency_penalty: null, presence_penalty: null, repetition_penalty: null,
    },
    reasoning:
      caps.effort.length > 0
        ? {
            mandatory: false,
            default_enabled: caps.reasoningDefault === "on",
            supported_efforts: [...caps.effort].reverse(),
            default_effort: caps.reasoningDefault === "on" ? "low" : null,
          }
        : null,
    // Proxy-specific, namespaced so strict clients ignore it. Tells a caller
    // whether a `response_format` request will actually be enforced.
    sublet: {
      backend: model.backend,
      // Every route to this model, default first. A client can pin one with
      // `provider:model`, the `provider` body field, or x-sublet-provider.
      providers: providersFor(model),
      json_schema: caps.jsonSchema,
      max_strict_schema_bytes: caps.maxStrictSchemaBytes,
      pricing_source: pricing.source,
      evidence_ids: model.evidence,
      evidence_verified_at: evidenceVerifiedAt(model.evidence),
    },
  };
}

/**
 * Every route, as its own addressable model id.
 *
 * The canonical id (`z-ai/glm-5.2`) is the default route, and each route is also
 * listed under its `provider:id` form (`zai:z-ai/glm-5.2`,
 * `openrouter:z-ai/glm-5.2`) carrying that route's own pricing.
 *
 * This is not cosmetic. Clients routinely validate a requested model against
 * `/v1/models` and look its price up there — one real consumer answers
 * "pricing is unavailable for model 'zai:glm-5.2'" and refuses to start
 * otherwise. Listing the routes makes the prefix syntax work everywhere, and
 * makes a cost estimate for the metered route actually reflect metered prices.
 */
export function modelsResponse(
  mode: PricingMode,
  available: ReadonlySet<string>,
  extra: readonly ModelEntry[] = [],
): { object: string; data: Record<string, unknown>[] } {
  const data: Record<string, unknown>[] = [];
  for (const model of MODELS) {
    const routes = providersFor(model).filter((backend) => available.has(backend));
    if (routes.length === 0) continue;

    // Canonical id first — the default route.
    data.push(toOpenRouterModel(model, mode));

    for (const backend of routes) {
      const bound = bindForListing(model, backend);
      if (!bound) continue;
      data.push({ ...toOpenRouterModel(bound, mode), id: `${backend}:${model.id}` });
    }
  }
  // Metered catalogue last, and never shadowing a subscription-backed entry —
  // if you hold a plan for a model, that is the route you should get by default.
  const owned = new Set(MODELS.map((m) => m.id.toLowerCase()));
  for (const entry of extra) {
    if (owned.has(entry.id.toLowerCase())) continue;
    data.push(toOpenRouterModel(entry, mode));
  }
  return { object: "list", data };
}

/** Flatten a model onto one route for listing. Mirrors `resolveRoute`'s binding. */
function bindForListing(model: ModelEntry, backend: string): ModelEntry | null {
  if (model.backend === backend) return model;
  const alternate = (model.alternates ?? []).find((a) => a.backend === backend);
  if (!alternate) return null;
  return {
    ...model,
    backend: alternate.backend,
    upstreamId: alternate.upstreamId,
    evidence: alternate.evidence,
    pricing: alternate.pricing ?? model.pricing,
    caps: { ...model.caps, ...alternate.caps },
  };
}
