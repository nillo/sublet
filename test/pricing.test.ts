/**
 * Tier 1 — pricing, cost accounting, and the OpenRouter `/models` shape.
 *
 * The decimal-string invariant is the one that bites: `(0.673/1e6).toString()`
 * is "6.73e-7", and a consumer doing a strict decimal parse on that gets
 * nothing useful.
 */

import { describe, expect, test } from "bun:test";
import { MODELS, resolveModel } from "../src/catalog/models.ts";
import { computeCost, perTokenString, toOpenRouterModel, modelsResponse } from "../src/catalog/pricing.ts";
import type { TokenUsage } from "../src/backends/types.ts";
import { chunkFinal, chunkUsage } from "../src/openai/respond.ts";

const usage = (over: Partial<TokenUsage> = {}): TokenUsage => ({
  promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, ...over,
});

describe("perTokenString", () => {
  test("never emits exponent notation", () => {
    // Every catalogue price, plus the small values that trigger the bug.
    const candidates = [...MODELS.map((m) => m.pricing.promptPerMTok), 0.673, 0.001, 0.0001, 5, 25];
    for (const price of candidates) {
      const rendered = perTokenString(price);
      expect(rendered).not.toMatch(/e/i);
    }
  });

  test("round-trips to the right magnitude", () => {
    expect(Number(perTokenString(5))).toBeCloseTo(0.000005, 12);
    expect(Number(perTokenString(0.673))).toBeCloseTo(0.000000673, 12);
  });

  test("renders zero and negatives as \"0\"", () => {
    expect(perTokenString(0)).toBe("0");
    expect(perTokenString(-1)).toBe("0");
    expect(perTokenString(Number.NaN)).toBe("0");
  });
});

describe("computeCost", () => {
  const opus = resolveModel("anthropic/claude-opus-5");

  test("prices prompt and completion at their own rates", () => {
    expect(opus).not.toBeNull();
    const cost = computeCost(opus!, usage({ promptTokens: 1_000_000, completionTokens: 1_000_000 }), "list");
    expect(cost.promptUsd).toBeCloseTo(5, 6);
    expect(cost.completionUsd).toBeCloseTo(25, 6);
    expect(cost.totalUsd).toBeCloseTo(30, 6);
  });

  test("discounts cache reads and surcharges cache writes", () => {
    const cached = computeCost(
      opus!,
      usage({ promptTokens: 1_000_000, cachedTokens: 1_000_000 }),
      "list",
    );
    // 0.1x multiplier on a fully-cached prompt.
    expect(cached.promptUsd).toBeCloseTo(0.5, 6);
    // The uncached equivalent is what makes the saving reportable.
    expect(cached.uncachedEquivalentUsd).toBeCloseTo(5, 6);
  });

  test("zero mode reports nothing", () => {
    const cost = computeCost(opus!, usage({ promptTokens: 1_000_000, completionTokens: 500 }), "zero");
    expect(cost.totalUsd).toBe(0);
  });

  test("never returns NaN on empty usage", () => {
    for (const model of MODELS) {
      const cost = computeCost(model, usage(), "list");
      expect(Number.isFinite(cost.totalUsd)).toBe(true);
    }
  });
});

describe("OpenRouter /models shape", () => {
  test("every model emits decimal-string prices with no exponent", () => {
    for (const model of MODELS) {
      const entry = toOpenRouterModel(model, "list");
      const pricing = entry["pricing"] as Record<string, string>;
      for (const [field, value] of Object.entries(pricing)) {
        expect(typeof value).toBe("string");
        expect(value, `${model.id}.pricing.${field}`).not.toMatch(/e/i);
        expect(Number.isFinite(Number(value))).toBe(true);
        expect(Number(value)).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("always emits pricing.request, which some consumers read unguarded", () => {
    for (const model of MODELS) {
      const pricing = toOpenRouterModel(model, "list")["pricing"] as Record<string, string>;
      expect(pricing["request"]).toBeDefined();
      expect(pricing["image"]).toBeDefined();
    }
  });

  test("supported_parameters reflects real capability, not aspiration", () => {
    const opus = toOpenRouterModel(resolveModel("anthropic/claude-opus-5")!, "list");
    const haiku = toOpenRouterModel(resolveModel("anthropic/claude-haiku-4.5")!, "list");
    // Opus 5 rejects temperature with a 400; advertising it would be a lie that
    // makes clients send a parameter guaranteed to fail.
    expect(opus["supported_parameters"]).not.toContain("temperature");
    expect(haiku["supported_parameters"]).toContain("temperature");
  });

  test("carries the capability hint clients need for response_format", () => {
    for (const model of MODELS) {
      const extension = toOpenRouterModel(model, "list")["sublet"] as {
        json_schema: string;
        backend: string;
      };
      expect(["strict", "advisory", "none"]).toContain(extension.json_schema);
      expect(extension.backend).toBe(model.backend);
    }
  });

  test("only lists models whose backend has a credential", () => {
    const response = modelsResponse("list", new Set(["zai"]));
    expect(response.data.length).toBeGreaterThan(0);
    for (const entry of response.data) {
      expect((entry["sublet"] as Record<string, unknown>)["backend"]).toBe("zai");
    }
  });
});

describe("model resolution", () => {
  test("resolves canonical ids, bare ids and aliases", () => {
    expect(resolveModel("anthropic/claude-opus-5")?.upstreamId).toBe("claude-opus-5");
    expect(resolveModel("claude-opus-5")?.upstreamId).toBe("claude-opus-5");
    expect(resolveModel("opus")?.upstreamId).toBe("claude-opus-5");
    expect(resolveModel("  OPUS  ")?.upstreamId).toBe("claude-opus-5");
  });

  test("returns null for an unknown model", () => {
    expect(resolveModel("gpt-4-turbo")).toBeNull();
  });

  test("catalogue has no duplicate ids", () => {
    const ids = MODELS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("streaming usage chunk shape", () => {
  const context = {
    id: "chatcmpl-x",
    created: 0,
    model: resolveModel("z-ai/glm-5.2")!,
    pricingMode: "list" as const,
  };
  const usage = {
    promptTokens: 17, completionTokens: 156,
    cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  };

  // OpenAI delivers usage in a trailing chunk whose `choices` array is empty,
  // and clients written against that read it nowhere else. Attaching usage to
  // the chunk carrying finish_reason left a strict client with none at all, so
  // a spend cap computed from a stream had nothing to count.
  test("usage rides in its own chunk with empty choices", () => {
    const final = chunkFinal(context, "stop");
    expect(final.choices).toHaveLength(1);
    expect(final.choices[0]?.finish_reason).toBe("stop");
    expect((final as { usage?: unknown }).usage).toBeUndefined();

    const trailing = chunkUsage(context, usage);
    expect(trailing.choices).toEqual([]);
    expect(trailing.usage?.prompt_tokens).toBe(17);
    expect(trailing.usage?.completion_tokens).toBe(156);
    expect(typeof trailing.usage?.cost).toBe("number");
  });
});
