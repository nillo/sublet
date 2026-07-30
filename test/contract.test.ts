/**
 * Tier 3 — HTTP contract tests.
 *
 * These assert the behaviours real clients depend on, each traceable to an
 * observed requirement rather than invented. No upstream is contacted: every
 * case here either fails before dispatch or hits an open route.
 *
 * That last sentence is load-bearing and was once untrue. Two cases here used to
 * POST a completion whose model resolved to a real backend, so on any machine
 * holding a Claude credential they spent subscription quota and inherited the
 * backend's 300s timeout against Bun's 5s per-test deadline — a test that failed
 * on network weather. Anything asserting behaviour *after* dispatch belongs in a
 * unit test against the response builder, not here. If you add a case that POSTs
 * a completion, make it fail before dispatch.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runProxy, type ProxyHandle } from "../src/server.ts";
import { assertBindSafety, loadConfig } from "../src/config.ts";
import { ProxyError, mapUpstreamStatus, parseRetryAfter } from "../src/errors.ts";
import { normalizeChatRequest } from "../src/openai/normalize.ts";
import { buildChatResponse } from "../src/openai/respond.ts";

let handle: ProxyHandle;
let base: string;

beforeAll(async () => {
  // Port 0 => the OS picks a free one, so tests never collide with a running server.
  // `meteredFallback: false` also stops runProxy warming the OpenRouter catalogue,
  // which is a background network fetch this file must not make.
  handle = await runProxy({
    port: 0, host: "127.0.0.1", logLevel: "silent", meteredFallback: false,
  });
  base = handle.url;
});

afterAll(async () => {
  await handle?.close();
});

describe("open routes", () => {
  test("/healthz exposes only liveness", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; backends?: string[] };
    expect(body.status).toBe("ok");
    expect(body.backends).toBeUndefined();
  });

  test("/v1/health reports detailed local state", async () => {
    const response = await fetch(`${base}/v1/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; backends: string[]; queued: number };
    expect(body.status).toBe("ok");
    expect(Array.isArray(body.backends)).toBe(true);
    expect(body.queued).toBe(0);
  });

  test("/v1/models is reachable with NO Authorization header", async () => {
    // Clients fetch the catalogue before a key is configured, and at least one
    // real consumer sends no Authorization at all. Gating this turns "list the
    // models" into a hard startup failure.
    const response = await fetch(`${base}/v1/models`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { object: string; data: unknown[] };
    expect(body.object).toBe("list");
  });

  test("/api/v1 alias serves the same catalogue as /v1", async () => {
    // OpenAI clients use /v1; OpenRouter clients use /api/v1. Supporting both
    // means integration is only ever a base-URL change.
    const [v1, apiV1] = await Promise.all([
      fetch(`${base}/v1/models`).then((r) => r.json()),
      fetch(`${base}/api/v1/models`).then((r) => r.json()),
    ]);
    expect(apiV1).toEqual(v1);
  });

  test("every listed model has finite, non-negative prices", async () => {
    const body = (await (await fetch(`${base}/v1/models`)).json()) as {
      data: Array<{ id: string; pricing: Record<string, string> }>;
    };
    for (const model of body.data) {
      for (const [field, value] of Object.entries(model.pricing)) {
        const parsed = Number.parseFloat(value);
        expect(Number.isFinite(parsed), `${model.id}.pricing.${field} = ${value}`).toBe(true);
        expect(parsed).toBeGreaterThanOrEqual(0);
      }
      // Read unguarded by at least one real consumer.
      expect(model.pricing["request"]).toBeDefined();
    }
  });
});

describe("error envelope", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("malformed JSON returns a 400 in the OpenAI error shape", async () => {
    const response = await post("{not json");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { message: string; type: string; code: string } };
    // Clients narrow on this shape; a bare string body would break them.
    expect(body.error).toBeDefined();
    expect(typeof body.error.message).toBe("string");
    expect(typeof body.error.type).toBe("string");
    expect(typeof body.error.code).toBe("string");
  });

  test("an explicitly unknown model is rejected by default", () => {
    expect(() =>
      normalizeChatRequest(
        { model: "totally-made-up/model", messages: [{ role: "user", content: "hi" }] },
        {
          requestId: "t",
          signal: new AbortController().signal,
          reasoningBudgetGuard: true,
          meteredAvailable: false,
          defaultModel: "anthropic/claude-haiku-4.5",
        },
      ),
    ).toThrow();
  });

  test("unknown-model substitution is opt-in and remains visible", () => {
    const { request, substitutedFor } = normalizeChatRequest(
      { model: "totally-made-up/model", messages: [{ role: "user", content: "hi" }] },
      {
        requestId: "t",
        signal: new AbortController().signal,
        reasoningBudgetGuard: true,
        meteredAvailable: false,
        defaultModel: "anthropic/claude-haiku-4.5",
        substituteUnknownModels: true,
      },
    );
    expect(request.model.id).toBe("anthropic/claude-haiku-4.5");
    expect(substitutedFor).toBe("totally-made-up/model");

    const body = buildChatResponse(
      {
        text: "ok",
        toolCalls: [],
        finishReason: "stop",
        usage: {
          promptTokens: 1, completionTokens: 1, cachedTokens: 0,
          cacheWriteTokens: 0, reasoningTokens: 0,
        },
        upstreamModel: "claude-haiku-4-5",
      },
      {
        id: "chatcmpl-t",
        created: 0,
        model: request.model,
        pricingMode: "list",
        substitutedFor,
      },
    );
    expect(body.model).toBe("anthropic/claude-haiku-4.5");
    const sublet = body.sublet as Record<string, unknown>;
    expect(sublet["substituted_for"]).toBe("totally-made-up/model");
    expect(sublet["substituted_reason"]).toBeDefined();
  });

  test("a missing model uses the default rather than erroring", async () => {
    // Pin a provider the default model cannot reach, so resolution fails *after*
    // the default has been applied but *before* any upstream dispatch. A 404
    // proves the default was substituted; a 400 `missing_model` would mean it
    // never was. Asserting only "not 400" would instead send a live request.
    const response = await post({
      messages: [{ role: "user", content: "hi" }],
      provider: { only: ["zai"] },
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("model_not_available_on_provider");
  });

  test("empty messages is a 400", async () => {
    expect((await post({ model: "opus", messages: [] })).status).toBe(400);
  });

  test("unknown route is a 404 in the same envelope", async () => {
    const response = await fetch(`${base}/v1/nope`);
    expect(response.status).toBe(404);
    expect((await response.json() as { error?: unknown }).error).toBeDefined();
  });

  test("oversize body is rejected with 413", async () => {
    // The cap is set explicitly rather than inherited from the default, which
    // is 32 MiB so that an ordinary base64 image fits. Hard-coding a size that
    // happened to exceed the old 2 MiB default made this test a tripwire on the
    // default rather than on the cap it is meant to check.
    const small = await runProxy({
      port: 0, host: "127.0.0.1", logLevel: "silent", meteredFallback: false, maxBodyBytes: 64 * 1024,
    });
    try {
      const huge = "x".repeat(128 * 1024);
      const response = await fetch(`${small.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "opus", messages: [{ role: "user", content: huge }] }),
      });
      expect(response.status).toBe(413);
      // Truncated mid-upload, so the socket cannot carry another request.
      expect(response.headers.get("connection")).toBe("close");
    } finally {
      await small.close();
    }
  });

  test("browser-origin requests are rejected before routing", async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ model: "opus", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(403);
    expect((await response.json() as { error: { code: string } }).error.code)
      .toBe("browser_request_forbidden");
  });

  test("non-JSON completion requests are rejected with 415", async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(response.status).toBe(415);
  });

  test("a DNS-rebinding Host is rejected on tokenless loopback", async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "attacker.example:8788" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("host_not_allowed");
  });

  test("JSON with a charset passes the media-type gate", async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("invalid_json");
  });

  test("OPTIONS never enables CORS", async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "POST",
      },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("authentication", () => {
  let secured: ProxyHandle;
  let securedBase: string;

  beforeAll(async () => {
    secured = await runProxy({
      port: 0, host: "127.0.0.1", token: "s3cret", logLevel: "silent", meteredFallback: false,
    });
    securedBase = secured.url;
  });
  afterAll(async () => { await secured?.close(); });

  test("completion routes require the bearer token", async () => {
    const response = await fetch(`${securedBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "opus", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(401);
  });

  test("a wrong token is rejected", async () => {
    const response = await fetch(`${securedBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ model: "opus", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(401);
  });

  test("/v1/models stays open but only a valid token gets the live view", async () => {
    const publicResponse = await fetch(`${securedBase}/v1/models`);
    const invalidResponse = await fetch(`${securedBase}/v1/models`, {
      headers: { authorization: "Bearer wrong" },
    });
    const liveResponse = await fetch(`${securedBase}/v1/models`, {
      headers: { authorization: "Bearer s3cret" },
    });
    expect(publicResponse.status).toBe(200);
    expect(invalidResponse.status).toBe(200);
    expect(liveResponse.status).toBe(200);
    const publicBody = await publicResponse.json() as { data: unknown[] };
    const invalidBody = await invalidResponse.json() as { data: unknown[] };
    expect(invalidBody).toEqual(publicBody);
    expect(publicBody.data.length).toBeGreaterThan(0);
    expect((await fetch(`${securedBase}/healthz`)).status).toBe(200);
  });

  test("detailed health requires the configured token", async () => {
    expect((await fetch(`${securedBase}/v1/health`)).status).toBe(401);
    expect((await fetch(`${securedBase}/v1/health`, {
      headers: { authorization: "Bearer s3cret" },
    })).status).toBe(200);
  });
});

describe("bind safety", () => {
  test("refuses a non-loopback bind with no client token", () => {
    // The process holds live subscription credentials; an open bind would let
    // anything on the network spend the user's plan.
    expect(() => assertBindSafety(loadConfig({ host: "0.0.0.0", token: null }))).toThrow(/refusing to bind/);
  });

  test("allows a non-loopback bind once a token is set", () => {
    expect(() => assertBindSafety(loadConfig({ host: "0.0.0.0", token: "s3cret" }))).not.toThrow();
  });

  test("loopback needs no token", () => {
    expect(() => assertBindSafety(loadConfig({ host: "127.0.0.1", token: null }))).not.toThrow();
  });
});

describe("upstream status mapping", () => {
  test("a short rate limit stays a retryable 429 with integer Retry-After", () => {
    const error = mapUpstreamStatus("Claude", 429, "30", "slow down");
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(30);
    expect(Number.isInteger(error.retryAfterSeconds)).toBe(true);
  });

  test("a multi-hour window becomes 402, not 429", () => {
    // Clients clamp 429 cooldowns to minutes. Reporting a 5-hour subscription
    // window as 429 makes them spin for hours instead of stopping.
    const error = mapUpstreamStatus("Claude", 429, "18000", "window exhausted");
    expect(error.status).toBe(402);
    expect(error.type).toBe("insufficient_quota");
  });

  test("401 becomes an authentication error", () => {
    expect(mapUpstreamStatus("Claude", 401, null, "bad token").status).toBe(401);
  });

  test("5xx becomes a retryable 503", () => {
    const error = mapUpstreamStatus("Claude", 500, null, "boom");
    expect(error.status).toBe(503);
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("426 is reported as a proxy fault, not a caller fault", () => {
    // Grok answers 426 when the client-version header is stale. That is our bug
    // to fix, so it must not surface to the caller as a 4xx they can act on.
    const error = mapUpstreamStatus("Grok", 426, null, "version outdated");
    expect(error.status).toBe(502);
    expect(error.code).toBe("client_version_required");
  });

  test("an upstream 400 preserves the provider's message", () => {
    const error = mapUpstreamStatus("Claude", 400, null, "The compiled grammar is too large");
    expect(error.status).toBe(400);
    expect(error.message).toContain("grammar is too large");
  });

  test("parseRetryAfter handles seconds and HTTP dates", () => {
    expect(parseRetryAfter("42")).toBe(42);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("garbage")).toBeNull();
    const future = new Date(Date.now() + 60_000).toUTCString();
    expect(parseRetryAfter(future)).toBeGreaterThan(50);
  });

  test("ProxyError renders the OpenAI envelope", () => {
    const envelope = new ProxyError(400, "invalid_request_error", "nope", { code: "x" }).toEnvelope();
    expect(envelope).toEqual({ error: { message: "nope", type: "invalid_request_error", code: "x" } });
  });
});
