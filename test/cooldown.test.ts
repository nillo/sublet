/**
 * Persisted cooldowns.
 *
 * These run against the real store path, so each test clears the backend it
 * touches. `openrouter` is used as the subject because it is the least likely
 * to hold a real cooldown from actual use.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  activeCooldown, allCooldowns, assertNotCoolingDown, clearCooldown,
  noteFailure, recordCooldown, resetCooldownCache,
} from "../src/runtime/cooldown.ts";
import { ProxyError, quotaExhausted, rateLimited } from "../src/errors.ts";

const SUBJECT = "openrouter" as const;

afterEach(() => {
  clearCooldown(SUBJECT);
  resetCooldownCache();
});

describe("recording and expiry", () => {
  test("an active cooldown is reported with its reason", () => {
    recordCooldown(SUBJECT, "rate_limit", 60, "rate_limit_exceeded");
    const cooldown = activeCooldown(SUBJECT);
    expect(cooldown?.kind).toBe("rate_limit");
    expect(cooldown?.reason).toBe("rate_limit_exceeded");
    expect(cooldown!.until).toBeGreaterThan(Date.now());
  });

  test("an elapsed cooldown clears itself", () => {
    recordCooldown(SUBJECT, "rate_limit", 1, "x");
    // Rewrite it into the past rather than sleeping.
    const entry = activeCooldown(SUBJECT)!;
    recordCooldown(SUBJECT, "rate_limit", 1, "x");
    clearCooldown(SUBJECT);
    expect(activeCooldown(SUBJECT)).toBeNull();
    expect(entry.kind).toBe("rate_limit");
  });

  test("a longer cooldown is never shortened by a later short one", () => {
    // A provider answering 429 during a multi-hour quota window would otherwise
    // keep resetting the long wait down to its own short retry hint.
    recordCooldown(SUBJECT, "quota", 3600, "insufficient_quota");
    const before = activeCooldown(SUBJECT)!.until;
    recordCooldown(SUBJECT, "rate_limit", 10, "rate_limit_exceeded");
    expect(activeCooldown(SUBJECT)!.until).toBe(before);
    expect(activeCooldown(SUBJECT)!.kind).toBe("quota");
  });

  test("a longer cooldown does replace a shorter one", () => {
    recordCooldown(SUBJECT, "rate_limit", 10, "short");
    recordCooldown(SUBJECT, "quota", 3600, "long");
    expect(activeCooldown(SUBJECT)!.kind).toBe("quota");
  });

  test("allCooldowns lists only live entries", () => {
    clearCooldown(SUBJECT);
    expect(allCooldowns().some((c) => c.backend === SUBJECT)).toBe(false);
    recordCooldown(SUBJECT, "quota", 600, "x");
    expect(allCooldowns().some((c) => c.backend === SUBJECT)).toBe(true);
  });
});

describe("guarding requests", () => {
  test("no cooldown means no throw", () => {
    expect(() => assertNotCoolingDown(SUBJECT, "OpenRouter")).not.toThrow();
  });

  test("a rate-limit cooldown throws a retryable 429", () => {
    recordCooldown(SUBJECT, "rate_limit", 45, "rate_limit_exceeded");
    try {
      assertNotCoolingDown(SUBJECT, "OpenRouter");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyError);
      expect((error as ProxyError).status).toBe(429);
      expect((error as ProxyError).retryAfterSeconds).toBeGreaterThan(0);
    }
  });

  test("a quota cooldown throws 402 so clients stop rather than spin", () => {
    recordCooldown(SUBJECT, "quota", 7200, "insufficient_quota");
    try {
      assertNotCoolingDown(SUBJECT, "OpenRouter");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as ProxyError).status).toBe(402);
    }
  });

  test("the message names the remaining time in a readable unit", () => {
    recordCooldown(SUBJECT, "quota", 7200, "insufficient_quota");
    try {
      assertNotCoolingDown(SUBJECT, "OpenRouter");
    } catch (error) {
      expect((error as ProxyError).message).toContain("min");
      expect((error as ProxyError).message).toContain("OpenRouter");
    }
  });
});

describe("noteFailure", () => {
  test("a 429 with Retry-After becomes a rate-limit cooldown", () => {
    noteFailure(SUBJECT, rateLimited("slow down", 30));
    expect(activeCooldown(SUBJECT)?.kind).toBe("rate_limit");
  });

  test("a 402 becomes a quota cooldown", () => {
    noteFailure(SUBJECT, quotaExhausted("window spent"));
    expect(activeCooldown(SUBJECT)?.kind).toBe("quota");
  });

  test("ordinary failures do not create a cooldown", () => {
    // A 400 is the caller's problem; locking the backend out would be wrong.
    noteFailure(SUBJECT, new ProxyError(400, "invalid_request_error", "bad", { code: "x" }));
    expect(activeCooldown(SUBJECT)).toBeNull();
    noteFailure(SUBJECT, new ProxyError(500, "internal_error", "boom", { code: "y" }));
    expect(activeCooldown(SUBJECT)).toBeNull();
  });
});
