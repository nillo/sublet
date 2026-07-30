/**
 * The model catalog.
 *
 * A TypeScript const array rather than YAML, deliberately: the compiler catches
 * a missing price or capability field, and this table decides where a request
 * is routed and which credential is used — not something a stray edit to a
 * config file should be able to change silently.
 *
 * Every capability flag here was measured, not assumed. See
 * `docs/phase-0-findings.md` for the probes behind them; the interesting ones:
 *
 *  - `samplingParams: false` on opus-5/sonnet-5 — verified 400
 *    "`temperature` is deprecated for this model". OpenRouter's catalogue
 *    *claims* temperature is supported on opus-5, so trusting published
 *    metadata here would have shipped a broken backend.
 *  - `maxStrictSchemaBytes` — Anthropic compiles strict schemas into a decoding
 *    grammar with an undocumented ceiling, bisected to accept 3068B and reject
 *    3862B. Set to 3000 to stay under it.
 *  - `jsonSchema: "advisory"` on z.ai — it returns 200 and markdown-fenced JSON
 *    rather than enforcing the schema.
 *  - `reasoningDefault: "on"` — these models spend the `max_tokens` budget on
 *    thinking before emitting a visible token. GLM-5.2 used 24 of 27 completion
 *    tokens reasoning about "Reply with exactly: OK".
 */

import type { BackendId, Effort } from "../backends/types.ts";
import { lookupCatalog } from "./openrouter-catalog.ts";
import { ROUTE_EVIDENCE } from "./evidence.ts";

/** How faithfully a backend honours a requested JSON Schema. */
export type JsonSchemaSupport =
  /** Grammar-enforced. Output is guaranteed to validate. */
  | "strict"
  /** Accepted and usually followed, but not enforced. Validate downstream. */
  | "advisory"
  /** Not supported at all; the proxy must fall back. */
  | "none";

export interface ModelCaps {
  /** false => strip temperature/top_p/top_k, or the request 400s. */
  samplingParams: boolean;
  jsonSchema: JsonSchemaSupport;
  /**
   * Ceiling on a strict schema's serialised size, in bytes. Over this the
   * backend rejects the request, so the proxy pre-flights locally and falls
   * back rather than spending a round trip to find out. `null` = no known limit.
   */
  maxStrictSchemaBytes: number | null;
  /** Whether forced non-strict tool use is available as a large-schema fallback. */
  toolFallback: boolean;
  tools: boolean;
  streaming: boolean;
  vision: boolean;
  /** Empty array => the backend has no effort control. */
  effort: readonly Effort[];
  /**
   * Whether reasoning runs when the client says nothing. When "on", the proxy
   * enforces an output-budget floor so thinking cannot consume the whole
   * `max_tokens` and return empty content.
   */
  reasoningDefault: "on" | "off";
  /** Minimum prefix length that can be cached, in tokens. null = no prompt caching. */
  promptCacheMinTokens: number | null;
  /**
   * Smallest output budget that reliably leaves room for a visible answer once
   * reasoning has taken its share. Omit for the 1024 default.
   *
   * GLM-4.6 needs far more than the default: measured at 833-1133 reasoning
   * tokens before its first visible token on a trivial prompt, so at 1024 it
   * only just fits and at 512 it returns HTTP 200 with empty content.
   */
  reasoningBudgetFloor?: number;
}

export interface ModelPricing {
  /** USD per million tokens. */
  promptPerMTok: number;
  completionPerMTok: number;
  /** Flat per-request charge, if the provider has one. */
  requestUsd: number;
  /** Multipliers applied to promptPerMTok for cached reads / cache writes. */
  cacheReadMultiplier: number;
  cacheWriteMultiplier: number;
  /** Where these numbers came from, so staleness is auditable. */
  source: string;
}

/**
 * One route to a model: which backend serves it, and under what id there.
 *
 * The same model is often reachable more than one way — GLM-5.2 through the
 * z.ai coding plan or metered through OpenRouter, Claude through a Max
 * subscription or metered. They differ in price, in id, and sometimes in
 * capability, so a route is a binding rather than just a backend name.
 */
export interface ProviderBinding {
  backend: BackendId;
  /** What this backend calls the model. */
  upstreamId: string;
  /** Versioned probe records supporting this route's capability claims. */
  evidence: readonly string[];
  /** Omit to inherit the model's default pricing. */
  pricing?: ModelPricing;
  /** Sparse overrides for capabilities that differ on this route. */
  caps?: Partial<ModelCaps>;
}

export interface ModelEntry {
  /** OpenRouter-style slug that clients request. */
  id: string;
  backend: BackendId;
  /** What we send upstream — often differs from the public slug. */
  upstreamId: string;
  /** Versioned probe records supporting the default route. */
  evidence: readonly string[];
  /**
   * Additional routes to the same model. The top-level backend/upstreamId is
   * the default; these are opt-in via `provider:model`, the `provider` body
   * field, or the `x-sublet-provider` header.
   */
  alternates?: readonly ProviderBinding[];
  displayName: string;
  description: string;
  contextLength: number;
  maxOutput: number;
  pricing: ModelPricing;
  caps: ModelCaps;
  /** Alternative ids accepted for this entry (bare upstream id, common aliases). */
  aliases?: readonly string[];
}

// Anthropic first-party list prices (authoritative, 2026-06-24 snapshot).
// Sonnet 5 carries a $2/$10 introductory rate through 2026-08-31; the standing
// list rate is used here so cost estimates don't jump when the intro lapses.
const ANTHROPIC_CACHE = { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 } as const;

export const MODELS: readonly ModelEntry[] = [
  // ------------------------------------------------------------- claude-max
  {
    id: "anthropic/claude-opus-5",
    backend: "claude-max",
    upstreamId: "claude-opus-5",
    evidence: ROUTE_EVIDENCE["claude-max"],
    displayName: "Claude Opus 5",
    description: "Anthropic's Opus-tier model, served from a Claude Max subscription.",
    contextLength: 1_000_000,
    maxOutput: 128_000,
    pricing: {
      promptPerMTok: 5, completionPerMTok: 25, requestUsd: 0,
      ...ANTHROPIC_CACHE, source: "anthropic list price 2026-06-24",
    },
    caps: {
      samplingParams: false, // verified 400: "`temperature` is deprecated for this model"
      jsonSchema: "strict",
      maxStrictSchemaBytes: 3000, // bisected: 3068B accepted, 3862B rejected
      toolFallback: true, // non-strict tool_use accepted the full 10.8KB schema
      tools: true, streaming: true, vision: true,
      effort: ["low", "medium", "high", "xhigh", "max"],
      reasoningDefault: "on", // thinking is on by default and shares max_tokens
      promptCacheMinTokens: 512,
    },
    aliases: ["claude-opus-5", "opus-5", "opus"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "anthropic/claude-opus-5",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 5, completionPerMTok: 25, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter anthropic/claude-opus-5 2026-07-26",
      },
    }],
  },
  {
    id: "anthropic/claude-sonnet-5",
    backend: "claude-max",
    upstreamId: "claude-sonnet-5",
    evidence: ROUTE_EVIDENCE["claude-max"],
    displayName: "Claude Sonnet 5",
    description: "Anthropic's Sonnet-tier model, served from a Claude Max subscription.",
    contextLength: 1_000_000,
    maxOutput: 128_000,
    pricing: {
      promptPerMTok: 3, completionPerMTok: 15, requestUsd: 0,
      ...ANTHROPIC_CACHE, source: "anthropic list price 2026-06-24 (intro $2/$10 to 2026-08-31)",
    },
    caps: {
      samplingParams: false, // non-default sampling params rejected
      jsonSchema: "strict",
      maxStrictSchemaBytes: 3000,
      toolFallback: true,
      tools: true, streaming: true, vision: true,
      effort: ["low", "medium", "high", "xhigh", "max"],
      reasoningDefault: "on",
      promptCacheMinTokens: 1024,
    },
    aliases: ["claude-sonnet-5", "sonnet-5", "sonnet"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "anthropic/claude-sonnet-5",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 2, completionPerMTok: 10, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter anthropic/claude-sonnet-5 2026-07-26 (intro rate)",
      },
    }],
  },
  {
    id: "anthropic/claude-haiku-4.5",
    backend: "claude-max",
    upstreamId: "claude-haiku-4-5",
    evidence: ROUTE_EVIDENCE["claude-max"],
    displayName: "Claude Haiku 4.5",
    description: "Anthropic's fast tier. The only Claude model here that still accepts sampling params.",
    contextLength: 200_000,
    maxOutput: 64_000,
    pricing: {
      promptPerMTok: 1, completionPerMTok: 5, requestUsd: 0,
      ...ANTHROPIC_CACHE, source: "anthropic list price 2026-06-24",
    },
    caps: {
      samplingParams: true,
      jsonSchema: "strict",
      maxStrictSchemaBytes: 3000,
      toolFallback: true,
      tools: true, streaming: true, vision: true,
      effort: [], // effort errors on Haiku 4.5
      reasoningDefault: "off",
      promptCacheMinTokens: 4096,
    },
    aliases: ["claude-haiku-4-5", "haiku-4.5", "haiku"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "anthropic/claude-haiku-4.5",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 1, completionPerMTok: 5, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter anthropic/claude-haiku-4.5 2026-07-26",
      },
    }],
  },

  // -------------------------------------------------------------------- z.ai
  {
    id: "z-ai/glm-5.2",
    backend: "zai",
    upstreamId: "glm-5.2",
    evidence: ROUTE_EVIDENCE.zai,
    displayName: "GLM-5.2",
    description: "Zhipu GLM-5.2 via the z.ai coding plan.",
    contextLength: 1_048_576,
    maxOutput: 131_072,
    pricing: {
      promptPerMTok: 0.673, completionPerMTok: 2.116, requestUsd: 0,
      cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
      source: "openrouter z-ai/glm-5.2 2026-07-26",
    },
    caps: {
      samplingParams: true,
      jsonSchema: "advisory", // returns markdown-fenced JSON; not enforced
      maxStrictSchemaBytes: null,
      toolFallback: true,
      tools: true, streaming: true, vision: false,
      effort: [],
      reasoningDefault: "on", // 24 of 27 completion tokens spent reasoning on "OK"
      promptCacheMinTokens: null,
    },
    aliases: ["glm-5.2", "zai-coding-plan/glm-5.2"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "z-ai/glm-5.2",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 0.673, completionPerMTok: 2.116, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter z-ai/glm-5.2 2026-07-26",
      },
    }],
  },
  {
    id: "z-ai/glm-4.6",
    backend: "zai",
    upstreamId: "glm-4.6",
    evidence: ROUTE_EVIDENCE.zai,
    displayName: "GLM-4.6",
    description: "Zhipu GLM-4.6 via the z.ai coding plan.",
    contextLength: 204_800,
    maxOutput: 131_072,
    pricing: {
      promptPerMTok: 0.5, completionPerMTok: 2, requestUsd: 0,
      cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
      source: "openrouter z-ai/glm-4.6 2026-07-26",
    },
    caps: {
      samplingParams: true,
      // No *schema-guided* path on GLM-4.6, measured three ways:
      //   response_format json_schema -> ignored; returned prose/Python code
      //   forced tool_choice          -> consumes the whole budget, no tool call
      //   tool_choice: auto           -> works, but "auto" is not a guarantee
      // Advertising `response_format` here would make clients ask for something
      // that silently returns prose, so it is declared unsupported instead and
      // a json_schema request gets an explicit 400 naming the alternatives.
      //
      // This flag governs schema guidance only, and the model is not otherwise
      // impaired: chat, streaming and ordinary tool calls all pass, and
      // `response_format: json_object` returns valid JSON — re-measured
      // 2026-07-26, `{"city":"Utrecht","temp_c":14}` on the first attempt. So
      // "GLM-4.6 has no structured output" is too broad a claim to repeat: what
      // it lacks is the guarantee, not the ability to emit JSON.
      jsonSchema: "none",
      maxStrictSchemaBytes: null,
      // GLM-4.6 does NOT honour a forced tool_choice: measured, it consumes the
      // entire output budget and emits no tool call at all, while the same
      // request with tool_choice:auto succeeds in 80 tokens. So the tool rung is
      // unavailable here and structured output falls to response_format, whose
      // fenced JSON the response path unwraps.
      toolFallback: false,
      tools: true, streaming: true, vision: false,
      effort: [],
      reasoningDefault: "on",
      promptCacheMinTokens: null,
      // Measured: 833-1133 reasoning tokens before any visible output on a
      // trivial prompt. At 1024 it barely fits; at 512 it returns empty content.
      reasoningBudgetFloor: 2048,
    },
    aliases: ["glm-4.6"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "z-ai/glm-4.6",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 0.5, completionPerMTok: 2, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter z-ai/glm-4.6 2026-07-26",
      },
    }],
  },

  // -------------------------------------------------------------------- grok
  {
    id: "x-ai/grok-4.5",
    backend: "grok",
    upstreamId: "grok-4.5",
    evidence: ROUTE_EVIDENCE.grok,
    displayName: "Grok 4.5",
    description: "xAI Grok 4.5 via a Grok Build subscription.",
    contextLength: 500_000,
    maxOutput: 64_000,
    pricing: {
      promptPerMTok: 2, completionPerMTok: 6, requestUsd: 0,
      cacheReadMultiplier: 0.25, cacheWriteMultiplier: 1,
      source: "openrouter x-ai/grok-4.5 2026-07-26",
    },
    caps: {
      samplingParams: true,
      jsonSchema: "advisory", // not yet probed for enforcement; assume advisory
      maxStrictSchemaBytes: null,
      toolFallback: true,
      tools: true, streaming: true, vision: false,
      effort: ["low", "medium", "high"],
      reasoningDefault: "on",
      promptCacheMinTokens: null,
    },
    aliases: ["grok-4.5", "grok"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "x-ai/grok-4.5",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 2, completionPerMTok: 6, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter x-ai/grok-4.5 2026-07-26",
      },
    }],
  },

  // ------------------------------------------------------------------- codex
  {
    id: "openai/gpt-5.6-sol",
    backend: "codex",
    upstreamId: "gpt-5.6-sol",
    evidence: ROUTE_EVIDENCE.codex,
    displayName: "GPT-5.6 Sol",
    description:
      "OpenAI GPT-5.6 (sol) via a ChatGPT subscription through the Codex backend. " +
      "The most capable of the three tiers a ChatGPT account can reach; the " +
      "`-codex` and `-pro` variants are not available on one.",
    contextLength: 1_050_000,
    maxOutput: 128_000,
    pricing: {
      promptPerMTok: 5, completionPerMTok: 30, requestUsd: 0,
      cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
      source: "openrouter openai/gpt-5.6-sol 2026-07-26",
    },
    caps: {
      samplingParams: false, // reasoning models on the Responses API reject sampling params
      jsonSchema: "strict",
      maxStrictSchemaBytes: null, // OpenAI's limits are far above Anthropic's grammar ceiling
      toolFallback: true,
      tools: true, streaming: true, vision: true,
      effort: ["low", "medium", "high"],
      reasoningDefault: "on",
      promptCacheMinTokens: 1024,
    },
    aliases: ["gpt-5.6-sol", "gpt-5.6", "codex"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "openai/gpt-5.6-sol",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 5, completionPerMTok: 30, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter openai/gpt-5.6-sol 2026-07-26",
      },
    }],
  },

  // A ChatGPT account reaches three GPT-5.6 tiers, not one. That was missed
  // originally by generalising from two rejections — `gpt-5.3-codex` and plain
  // `gpt-5.6` both 400 — into "only sol works". Probed directly: luna and terra
  // are accepted and return content; only the `-pro` variants are refused.
  //
  // The tiers differ by 5x in price for the same context window, so leaving them
  // out meant every caller paid sol rates for work that did not need them.
  {
    id: "openai/gpt-5.6-luna",
    backend: "codex",
    upstreamId: "gpt-5.6-luna",
    evidence: ROUTE_EVIDENCE.codex,
    displayName: "GPT-5.6 Luna",
    description:
      "The cheapest GPT-5.6 tier a ChatGPT subscription can reach. Same 1M " +
      "context as sol at a fifth of the modelled cost.",
    contextLength: 1_050_000,
    maxOutput: 128_000,
    pricing: {
      promptPerMTok: 1, completionPerMTok: 6, requestUsd: 0,
      cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
      source: "openrouter openai/gpt-5.6-luna 2026-07-26",
    },
    caps: {
      samplingParams: false,
      jsonSchema: "strict",
      maxStrictSchemaBytes: null,
      toolFallback: true,
      tools: true, streaming: true, vision: true,
      effort: ["low", "medium", "high"],
      reasoningDefault: "on",
      promptCacheMinTokens: 1024,
    },
    aliases: ["gpt-5.6-luna", "luna"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "openai/gpt-5.6-luna",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 1, completionPerMTok: 6, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter openai/gpt-5.6-luna 2026-07-26",
      },
    }],
  },
  {
    id: "openai/gpt-5.6-terra",
    backend: "codex",
    upstreamId: "gpt-5.6-terra",
    evidence: ROUTE_EVIDENCE.codex,
    displayName: "GPT-5.6 Terra",
    description:
      "The middle GPT-5.6 tier on a ChatGPT subscription, between luna and sol.",
    contextLength: 1_050_000,
    maxOutput: 128_000,
    pricing: {
      promptPerMTok: 2.5, completionPerMTok: 15, requestUsd: 0,
      cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
      source: "openrouter openai/gpt-5.6-terra 2026-07-26",
    },
    caps: {
      samplingParams: false,
      jsonSchema: "strict",
      maxStrictSchemaBytes: null,
      toolFallback: true,
      tools: true, streaming: true, vision: true,
      effort: ["low", "medium", "high"],
      reasoningDefault: "on",
      promptCacheMinTokens: 1024,
    },
    aliases: ["gpt-5.6-terra", "terra"],
    alternates: [{
      backend: "openrouter",
      upstreamId: "openai/gpt-5.6-terra",
      evidence: ROUTE_EVIDENCE.openrouter,
      pricing: {
        promptPerMTok: 2.5, completionPerMTok: 15, requestUsd: 0,
        cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1,
        source: "openrouter openai/gpt-5.6-terra 2026-07-26",
      },
    }],
  },
];

// ------------------------------------------------------------------ resolution

const INDEX = new Map<string, ModelEntry>();
for (const entry of MODELS) {
  INDEX.set(entry.id.toLowerCase(), entry);
  for (const alias of entry.aliases ?? []) INDEX.set(alias.toLowerCase(), entry);
}

/** Resolve a client-supplied model string to its default route. Null when unknown. */
export function resolveModel(model: string): ModelEntry | null {
  return INDEX.get(model.trim().toLowerCase()) ?? null;
}

// ------------------------------------------------------------------- routing

export const BACKEND_IDS: readonly BackendId[] = [
  "claude-max", "zai", "grok", "codex", "openrouter",
];

/** Short, typo-tolerant names a caller may use for a backend. */
const BACKEND_ALIASES: Record<string, BackendId> = {
  "claude-max": "claude-max", claude: "claude-max", anthropic: "claude-max", max: "claude-max",
  zai: "zai", "z-ai": "zai", glm: "zai", zhipu: "zai",
  grok: "grok", xai: "grok", "x-ai": "grok",
  codex: "codex", chatgpt: "codex", openai: "codex",
  openrouter: "openrouter", or: "openrouter",
};

export function normalizeBackendName(name: string): BackendId | null {
  return BACKEND_ALIASES[name.trim().toLowerCase()] ?? null;
}

/** Every backend that can serve a model, default first. */
export function providersFor(model: ModelEntry): BackendId[] {
  return [model.backend, ...(model.alternates ?? []).map((a) => a.backend)];
}

/** Flatten a model onto one of its routes, so downstream code sees a plain entry. */
function bind(model: ModelEntry, backend: BackendId): ModelEntry | null {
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

/**
 * A model served by OpenRouter that we don't carry in the catalogue.
 *
 * OpenRouter is a passthrough, so gatekeeping it to a hand-maintained list
 * would make `openrouter:<anything>` fail for no reason. Pricing is unknown for
 * these, and saying so is better than inventing a number — `usage.cost` comes
 * back 0 with the source marked accordingly.
 */
function passthroughEntry(slug: string): ModelEntry {
  return {
    id: slug,
    backend: "openrouter",
    upstreamId: slug,
    evidence: ROUTE_EVIDENCE.openrouter,
    displayName: slug,
    description: "Passthrough to OpenRouter; not in the local catalogue.",
    contextLength: 128_000,
    maxOutput: 32_000,
    pricing: {
      promptPerMTok: 0, completionPerMTok: 0, requestUsd: 0,
      cacheReadMultiplier: 1, cacheWriteMultiplier: 1,
      source: "unknown (uncatalogued OpenRouter passthrough)",
    },
    caps: {
      samplingParams: true,
      jsonSchema: "advisory",
      maxStrictSchemaBytes: null,
      toolFallback: true,
      tools: true, streaming: true, vision: false,
      effort: [],
      reasoningDefault: "off",
      promptCacheMinTokens: null,
    },
  };
}

export interface RoutePreference {
  /** Ordered backend preferences, most-wanted first. From the `provider` field or header. */
  order?: readonly BackendId[];
  /** When false, a model that can't honour `order` is an error rather than a fallback. */
  allowFallbacks?: boolean;
  /**
   * When false, a model absent from the local catalogue is an error rather than
   * being served metered through OpenRouter. Set by
   * `SUBLET_METERED_FALLBACK=0` for a strictly subscription-only proxy.
   */
  allowMeteredFallback?: boolean;
  /**
   * Whether the OpenRouter backend actually has a credential. Without this the
   * catalogue lookup would happily route to a backend that cannot authenticate,
   * turning a servable request into `backend_unavailable` instead of letting it
   * reach the default model.
   */
  meteredAvailable?: boolean;
  /**
   * Model to fall back to when the request names one nothing can serve. Keeps a
   * client working instead of hard-failing; the substitution is reported back so
   * it is never silent.
   */
  defaultModel?: string;
}

/**
 * Which branch of `resolveRoute` produced the answer.
 *
 * These are not cosmetic: `catalogDefault` and `preferenceFallback` return from
 * the same statement but mean opposite things to an operator — "nobody asked for
 * a provider" versus "somebody asked and did not get it".
 */
export type RouteDecision =
  | "modelPrefix"            // `provider:model` prefix bound successfully
  | "openrouterPassthrough"  // `openrouter:` prefix, model not in the local catalogue
  | "providerOrder"          // a provider from the caller's order list bound
  | "preferenceFallback"     // an order was given, none bound, fallbacks allowed
  | "catalogDefault"         // no preference expressed
  | "meteredCatalogFallback" // unknown locally, served metered off the live catalogue
  | "defaultSubstitution";   // unservable, swapped for the configured default

/** Why a route could not be resolved. Distinct from the two error classes. */
export type RouteFailure =
  | "unknownPrefixedModel"      // recognized provider prefix, unknown model after it
  | "prefixProviderUnavailable" // known model, not served by the prefixed provider
  | "unknownModelNoFallback"    // unknown model and every fallback was unavailable
  | "providerOrderExhausted";   // known model, no order match, allow_fallbacks false

export interface RouteResolution {
  model: ModelEntry;
  /** True when the caller pinned the provider rather than taking the default. */
  pinned: boolean;
  /** Providers that could have served this model, for error messages and diagnostics. */
  available: BackendId[];
  /** Set when the requested model could not be served and a default was used. */
  substitutedFor?: string;
  /** Which branch produced this route. */
  decision: RouteDecision;
  /**
   * The backend matched out of the caller's order list, when that is what won.
   * Callers join this against their own preference sources to recover whether
   * the header or the body supplied it — `order` arrives here already flattened.
   */
  matchedFromOrder?: BackendId;
}

/** Carries the structured reason so callers never parse the message text. */
export class UnknownModelError extends Error {
  constructor(message: string, readonly failure: RouteFailure, readonly available: BackendId[] = []) {
    super(message);
  }
}
export class UnroutableModelError extends Error {
  constructor(message: string, readonly failure: RouteFailure, readonly available: BackendId[] = []) {
    super(message);
  }
}

/**
 * Resolve `model` (+ optional provider preference) to a concrete route.
 *
 * Three ways to pin a provider, in precedence order:
 *   1. `provider:model` in the model string — works in apps that only expose a
 *      model text field, which is most of them
 *   2. an explicit `order` preference (the `provider` body field or header)
 *   3. the catalogue default
 */
export function resolveRoute(input: string, preference: RoutePreference = {}): RouteResolution {
  const trimmed = input.trim();

  // 1. `provider:model` prefix. Guarded against colons that are part of a slug.
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const candidate = normalizeBackendName(trimmed.slice(0, colon));
    if (candidate) {
      const rest = trimmed.slice(colon + 1).trim();
      const base = resolveModel(rest);
      if (!base) {
        if (candidate === "openrouter") {
          return {
            model: passthroughEntry(rest),
            pinned: true,
            available: ["openrouter"],
            decision: "openrouterPassthrough",
          };
        }
        throw new UnknownModelError(
          `unknown model "${rest}". Known models: ${knownModelIds().join(", ")}`,
          "unknownPrefixedModel",
        );
      }
      const bound = bind(base, candidate);
      if (!bound) {
        throw new UnroutableModelError(
          `"${base.id}" is not available via ${candidate}. Available: ${providersFor(base).join(", ")}`,
          "prefixProviderUnavailable",
          providersFor(base),
        );
      }
      return { model: bound, pinned: true, available: providersFor(base), decision: "modelPrefix" };
    }
  }

  const base = resolveModel(trimmed);
  if (!base) {
    // Not one of ours. Fall through to OpenRouter, metered, using its real
    // catalogue entry so the price is right — a client whose model list predates
    // this proxy should keep working rather than hit a wall.
    const metered = preference.meteredAvailable === false ? null : lookupCatalog(trimmed);
    if (metered && preference.allowMeteredFallback !== false) {
      return {
        model: metered,
        pinned: false,
        available: ["openrouter"],
        decision: "meteredCatalogFallback",
      };
    }
    // Last resort: serve it on the default model rather than failing. Reported
    // as `substitutedFor` so the caller can see it got something other than what
    // it asked for — a silent swap would quietly corrupt a benchmark.
    if (preference.defaultModel) {
      const fallback = resolveModel(preference.defaultModel);
      if (fallback) {
        return {
          model: fallback,
          pinned: false,
          available: providersFor(fallback),
          substitutedFor: trimmed,
          decision: "defaultSubstitution",
        };
      }
    }
    throw new UnknownModelError(
      `unknown model "${trimmed}". Subscription-backed models: ${knownModelIds().join(", ")}. ` +
        `Any other model can be served metered through OpenRouter — set OPENROUTER_API_KEY.`,
      "unknownModelNoFallback",
    );
  }
  const available = providersFor(base);

  // 2. explicit preference order
  const order = preference.order ?? [];
  for (const wanted of order) {
    const bound = bind(base, wanted);
    if (bound) {
      return { model: bound, pinned: true, available, decision: "providerOrder", matchedFromOrder: wanted };
    }
  }
  if (order.length > 0 && preference.allowFallbacks === false) {
    throw new UnroutableModelError(
      `"${base.id}" is not available via ${order.join(", ")} and allow_fallbacks is false. ` +
        `Available: ${available.join(", ")}`,
      "providerOrderExhausted",
      available,
    );
  }

  // 3. catalogue default. Reached two ways, and the distinction matters to
  // anyone debugging why their provider pin did nothing.
  return {
    model: base,
    pinned: false,
    available,
    decision: order.length > 0 ? "preferenceFallback" : "catalogDefault",
  };
}

export function modelsForBackend(backend: BackendId): ModelEntry[] {
  return MODELS.filter((m) => m.backend === backend);
}

/** Every id and alias, for error messages and `sublet models`. */
export function knownModelIds(): string[] {
  return MODELS.map((m) => m.id);
}
