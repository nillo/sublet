/**
 * OpenRouter's live model catalogue, cached.
 *
 * The proxy's own catalogue only covers models you hold a subscription for.
 * Anything else — `google/gemini-2.5-flash`, `openai/gpt-4o` — has to come from
 * somewhere, and rejecting it would break any client whose model list was
 * written before this proxy existed.
 *
 * So unknown models fall through to OpenRouter, metered. Fetching their real
 * catalogue rather than inventing entries matters for two reasons: cost
 * estimates come out right, and clients that validate a model id against
 * `/v1/models` (several do) find it there.
 */

import type { ModelEntry } from "./models.ts";
import { ROUTE_EVIDENCE } from "./evidence.ts";

const CATALOG_URL = "https://openrouter.ai/api/v1/models";
/** Prices move rarely; an hour keeps a long run from re-fetching constantly. */
const TTL_MS = 60 * 60_000;

interface RawModel {
  id?: string;
  name?: string;
  description?: string;
  context_length?: number;
  architecture?: { input_modalities?: string[] };
  pricing?: Record<string, string>;
  top_provider?: { max_completion_tokens?: number | null };
  supported_parameters?: string[];
}

interface CacheState {
  fetchedAt: number;
  models: Map<string, ModelEntry>;
}

let cache: CacheState | null = null;
let inFlight: Promise<CacheState> | null = null;

const num = (value: string | undefined): number => {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

function toEntry(raw: RawModel): ModelEntry | null {
  if (!raw.id) return null;
  const pricing = raw.pricing ?? {};
  const supported = raw.supported_parameters ?? [];
  const inputs = raw.architecture?.input_modalities ?? [];

  return {
    id: raw.id,
    backend: "openrouter",
    upstreamId: raw.id,
    evidence: ROUTE_EVIDENCE.openrouter,
    displayName: raw.name ?? raw.id,
    description: raw.description?.slice(0, 300) ?? `${raw.id} via OpenRouter (metered).`,
    contextLength: raw.context_length ?? 128_000,
    maxOutput: raw.top_provider?.max_completion_tokens ?? 32_000,
    pricing: {
      // OpenRouter quotes per-token; our catalogue is per-million.
      promptPerMTok: num(pricing["prompt"]) * 1e6,
      completionPerMTok: num(pricing["completion"]) * 1e6,
      requestUsd: num(pricing["request"]),
      cacheReadMultiplier: num(pricing["prompt"]) > 0
        ? num(pricing["input_cache_read"]) / num(pricing["prompt"])
        : 1,
      cacheWriteMultiplier: num(pricing["prompt"]) > 0
        ? (num(pricing["input_cache_write"]) || num(pricing["prompt"])) / num(pricing["prompt"])
        : 1,
      source: "openrouter live catalogue",
    },
    caps: {
      // Trust OpenRouter's own metadata here: unlike the direct-subscription
      // backends, it normalises parameters upstream, so a param it advertises
      // will not 400 the way `temperature` does against Anthropic directly.
      samplingParams: supported.includes("temperature"),
      jsonSchema: supported.includes("structured_outputs")
        ? "strict"
        : supported.includes("response_format") ? "advisory" : "none",
      maxStrictSchemaBytes: null,
      toolFallback: supported.includes("tools"),
      tools: supported.includes("tools"),
      streaming: true,
      vision: inputs.includes("image"),
      effort: supported.includes("reasoning") ? ["low", "medium", "high"] : [],
      reasoningDefault: "off",
      promptCacheMinTokens: null,
    },
  };
}

async function load(): Promise<CacheState> {
  const response = await fetch(CATALOG_URL, {
    // This endpoint never legitimately redirects; following one could
    // only carry a live credential somewhere unintended.
    redirect: "error",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`OpenRouter catalogue returned HTTP ${response.status}`);
  const body = (await response.json()) as { data?: RawModel[] };
  const models = new Map<string, ModelEntry>();
  for (const raw of body.data ?? []) {
    const entry = toEntry(raw);
    if (entry) models.set(entry.id.toLowerCase(), entry);
  }
  return { fetchedAt: Date.now(), models };
}

/**
 * Warm the cache. Failure is non-fatal — a proxy that cannot reach OpenRouter
 * should still serve every subscription-backed model.
 */
export async function ensureCatalog(): Promise<CacheState | null> {
  if (cache && Date.now() - cache.fetchedAt < TTL_MS) return cache;
  if (inFlight) return inFlight;
  inFlight = load()
    .then((state) => { cache = state; return state; })
    .finally(() => { inFlight = null; });
  try {
    return await inFlight;
  } catch {
    return cache; // stale is better than nothing
  }
}

/** Synchronous lookup against whatever is cached. */
export function lookupCatalog(modelId: string): ModelEntry | null {
  return cache?.models.get(modelId.trim().toLowerCase()) ?? null;
}

export function catalogEntries(): ModelEntry[] {
  return cache ? [...cache.models.values()] : [];
}

export function catalogSize(): number {
  return cache?.models.size ?? 0;
}

export function catalogAge(): number | null {
  return cache ? Date.now() - cache.fetchedAt : null;
}

/** Test seam. */
export function resetCatalog(): void {
  cache = null;
  inFlight = null;
}

/**
 * Test seam: populate the cache without a network round trip, so the metered
 * fallback path can be exercised deterministically.
 */
export function seedCatalog(entries: ModelEntry[]): void {
  cache = {
    fetchedAt: Date.now(),
    models: new Map(entries.map((entry) => [entry.id.trim().toLowerCase(), entry])),
  };
  inFlight = null;
}
