/**
 * Provider routing — picking which backend serves a model.
 *
 * The same model is often reachable more than one way (subscription vs metered
 * OpenRouter), and those routes differ in price. Three channels can pin one,
 * because different clients can only reach different parts of the request.
 */

import { describe, expect, test } from "bun:test";
import {
  normalizeBackendName, providersFor, resolveModel, resolveRoute,
  UnknownModelError, UnroutableModelError,
} from "../src/catalog/models.ts";
import { normalizeChatRequest } from "../src/openai/normalize.ts";
import { ProxyError } from "../src/errors.ts";
import type { OpenAIChatRequest } from "../src/openai/types.ts";
import { assertDefaultModel } from "../src/config.ts";

const options = { requestId: "t", signal: new AbortController().signal, reasoningBudgetGuard: true };
const run = (body: OpenAIChatRequest, headerProvider?: string) =>
  normalizeChatRequest(body, { ...options, ...(headerProvider ? { headerProvider } : {}) });
const user = [{ role: "user" as const, content: "hi" }];

describe("backend name normalisation", () => {
  test("accepts common spellings", () => {
    expect(normalizeBackendName("claude")).toBe("claude-max");
    expect(normalizeBackendName("anthropic")).toBe("claude-max");
    expect(normalizeBackendName("z-ai")).toBe("zai");
    expect(normalizeBackendName("xai")).toBe("grok");
    expect(normalizeBackendName("chatgpt")).toBe("codex");
    expect(normalizeBackendName("  OpenRouter ")).toBe("openrouter");
  });

  test("returns null for a non-backend", () => {
    expect(normalizeBackendName("anthropic/claude-opus-5")).toBeNull();
    expect(normalizeBackendName("nope")).toBeNull();
  });
});

describe("resolveRoute", () => {
  test("defaults to the subscription route, not the metered one", () => {
    const route = resolveRoute("z-ai/glm-5.2");
    expect(route.model.backend).toBe("zai");
    expect(route.pinned).toBe(false);
    expect(route.available).toEqual(["zai", "openrouter"]);
  });

  test("a provider:model prefix pins the route", () => {
    const route = resolveRoute("openrouter:z-ai/glm-5.2");
    expect(route.model.backend).toBe("openrouter");
    expect(route.pinned).toBe(true);
    // The upstream id differs per provider — that is the point of a binding.
    expect(route.model.upstreamId).toBe("z-ai/glm-5.2");
  });

  test("pinning switches the price to that route's", () => {
    const subscription = resolveRoute("anthropic/claude-sonnet-5").model;
    const metered = resolveRoute("openrouter:anthropic/claude-sonnet-5").model;
    expect(subscription.pricing.promptPerMTok).toBe(3);
    expect(metered.pricing.promptPerMTok).toBe(2); // OpenRouter intro rate
    expect(metered.pricing.source).toContain("openrouter");
  });

  test("aliases work with a prefix too", () => {
    expect(resolveRoute("openrouter:opus").model.backend).toBe("openrouter");
    expect(resolveRoute("claude:opus").model.backend).toBe("claude-max");
  });

  test("preference order picks the first available route", () => {
    const route = resolveRoute("z-ai/glm-5.2", { order: ["openrouter", "zai"] });
    expect(route.model.backend).toBe("openrouter");
    expect(route.pinned).toBe(true);
  });

  test("an unavailable preference falls back by default", () => {
    // z.ai cannot serve Claude; without an explicit no-fallback the default wins.
    const route = resolveRoute("anthropic/claude-opus-5", { order: ["zai"] });
    expect(route.model.backend).toBe("claude-max");
    expect(route.pinned).toBe(false);
  });

  test("allow_fallbacks:false turns an unavailable preference into an error", () => {
    expect(() => resolveRoute("anthropic/claude-opus-5", { order: ["zai"], allowFallbacks: false }))
      .toThrow(UnroutableModelError);
  });

  test("pinning a provider that cannot serve the model is an error", () => {
    expect(() => resolveRoute("zai:anthropic/claude-opus-5")).toThrow(UnroutableModelError);
  });

  test("unknown model throws when no default and no metered fallback", () => {
    expect(() => resolveRoute("nope/nope", { meteredAvailable: false })).toThrow(UnknownModelError);
  });

  test("unknown model falls back to the configured default, and reports it", () => {
    // Degrading beats failing for a client whose model list predates this proxy,
    // but the swap has to be visible or it would quietly corrupt a benchmark.
    const route = resolveRoute("nope/nope", {
      meteredAvailable: false,
      defaultModel: "anthropic/claude-haiku-4.5",
    });
    expect(route.model.id).toBe("anthropic/claude-haiku-4.5");
    expect(route.substitutedFor).toBe("nope/nope");
  });

  test("a known model is never substituted", () => {
    const route = resolveRoute("z-ai/glm-5.2", { defaultModel: "anthropic/claude-haiku-4.5" });
    expect(route.model.id).toBe("z-ai/glm-5.2");
    expect(route.substitutedFor).toBeUndefined();
  });

  test("an unresolvable default still throws rather than silently passing", () => {
    expect(() => resolveRoute("nope/nope", { meteredAvailable: false, defaultModel: "also-nonsense" }))
      .toThrow(UnknownModelError);
  });

  test("openrouter passes through models absent from the catalogue", () => {
    // OpenRouter is a passthrough; gatekeeping it to a hand-maintained list
    // would reject valid models for no reason.
    const route = resolveRoute("openrouter:mistralai/mistral-large");
    expect(route.model.backend).toBe("openrouter");
    expect(route.model.upstreamId).toBe("mistralai/mistral-large");
    // Pricing is genuinely unknown — better to say so than invent a number.
    expect(route.model.pricing.source).toContain("unknown");
  });

  test("a slug containing a slash but no provider prefix still resolves", () => {
    expect(resolveRoute("anthropic/claude-opus-5").model.backend).toBe("claude-max");
  });

  test("providersFor lists the default first", () => {
    expect(providersFor(resolveModel("x-ai/grok-4.5")!)).toEqual(["grok", "openrouter"]);
    expect(providersFor(resolveModel("openai/gpt-5.6-sol")!)).toEqual(["codex", "openrouter"]);
  });
});

describe("routing through the request path", () => {
  test("prefix in the model field routes the request", () => {
    const { request, pinnedProvider } = run({ model: "openrouter:z-ai/glm-5.2", messages: user });
    expect(request.model.backend).toBe("openrouter");
    expect(pinnedProvider).toBe(true);
  });

  test("OpenRouter's provider.order field is honoured", () => {
    const { request } = run({
      model: "z-ai/glm-5.2", messages: user,
      provider: { order: ["openrouter"] },
    });
    expect(request.model.backend).toBe("openrouter");
  });

  test("provider.only implies no fallbacks", () => {
    // z.ai cannot serve a Claude model, and `only` forbids falling back.
    expect(() => run({
      model: "anthropic/claude-opus-5", messages: user,
      provider: { only: ["zai"] },
    })).toThrow(ProxyError);
  });

  test("the x-sublet-provider header routes the request", () => {
    const { request } = run({ model: "z-ai/glm-5.2", messages: user }, "openrouter");
    expect(request.model.backend).toBe("openrouter");
  });

  test("the header accepts a comma-separated fallback list", () => {
    const { request } = run({ model: "z-ai/glm-5.2", messages: user }, "codex,openrouter,zai");
    // codex cannot serve GLM, so the next viable preference wins.
    expect(request.model.backend).toBe("openrouter");
  });

  test("a model-string prefix outranks the header", () => {
    // The prefix is the only channel some apps have, so it must win.
    const { request } = run({ model: "zai:z-ai/glm-5.2", messages: user }, "openrouter");
    expect(request.model.backend).toBe("zai");
  });

  test("routing to an impossible provider is a 404, not a 400", () => {
    try {
      run({ model: "zai:anthropic/claude-opus-5", messages: user });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyError);
      // The request was well-formed; the route just does not exist.
      expect((error as ProxyError).status).toBe(404);
      expect((error as ProxyError).code).toBe("model_not_available_on_provider");
    }
  });

  test("capabilities follow the chosen route", () => {
    // Sampling params are stripped on the Claude Max route because Opus 5
    // rejects them; the binding carries that forward.
    const { droppedParams } = run({ model: "claude:opus", messages: user, temperature: 0.2 });
    expect(droppedParams).toContain("temperature");
  });
});

describe("startup validation", () => {
  // A typo in SUBLET_DEFAULT_MODEL used to surface only on the first request
  // that needed the fallback, as a 400 about a model the caller never asked for.
  test("an unresolvable default model is rejected at boot", () => {
    expect(() => assertDefaultModel({ defaultModel: "anthropic/typo-model" } as never))
      .toThrow(/not a known model/);
  });

  test("a real default model passes", () => {
    expect(() => assertDefaultModel({ defaultModel: "anthropic/claude-haiku-4.5" } as never))
      .not.toThrow();
  });

  test("an empty default is deliberate — refuse rather than substitute", () => {
    expect(() => assertDefaultModel({ defaultModel: "" } as never)).not.toThrow();
  });
});
