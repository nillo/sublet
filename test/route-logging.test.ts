/**
 * Route observability, and the log hardening it depends on.
 *
 * Two things are under test here and they are related. The `route` event is the
 * only way to see which of eight routing outcomes fired, and it necessarily
 * carries caller-supplied text (the requested model id). That text reaching a
 * log line is exactly what made escaping a prerequisite rather than a polish
 * item — an unescaped newline in a model id forges a whole second log record.
 */

import { describe, expect, test } from "bun:test";
import { createLogger, redact, sanitize, type Logger } from "../src/runtime/log.ts";
import { resolveRoute, type ModelEntry } from "../src/catalog/models.ts";
import { resetCatalog, seedCatalog } from "../src/catalog/openrouter-catalog.ts";
import { normalizeChatRequest } from "../src/openai/normalize.ts";
import { normalizeAnthropicRequest } from "../src/anthropic/ingress.ts";
import type { OpenAIChatRequest } from "../src/openai/types.ts";

// ---------------------------------------------------------------- log sink

interface Captured {
  level: "error" | "info" | "debug";
  message: string;
  fields: Record<string, unknown>;
}

function capturing(): { log: Logger; lines: Captured[] } {
  const lines: Captured[] = [];
  const at = (level: Captured["level"]) => (message: string, fields?: Record<string, unknown>) => {
    lines.push({ level, message, fields: fields ?? {} });
  };
  return { log: { error: at("error"), info: at("info"), debug: at("debug") }, lines };
}

const routeEvent = (lines: Captured[]): Record<string, unknown> => {
  const found = lines.find((l) => l.message === "route");
  if (!found) throw new Error("no route event emitted");
  return found.fields;
};

/** Collect what actually reached stdout, which is where line-forging shows up. */
function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const spy = console.log;
  console.log = (line: string) => void lines.push(line);
  try {
    fn();
  } finally {
    console.log = spy;
  }
  return lines;
}

/** A minimal live-catalogue entry, shaped like what the OpenRouter fetch builds. */
const meteredEntry = (id: string): ModelEntry => ({
  id,
  backend: "openrouter",
  upstreamId: id,
  evidence: ["test-evidence"],
  displayName: id,
  description: "seeded",
  contextLength: 128_000,
  maxOutput: 32_000,
  pricing: {
    promptPerMTok: 1, completionPerMTok: 2, requestUsd: 0,
    cacheReadMultiplier: 1, cacheWriteMultiplier: 1, source: "test",
  },
  caps: {
    samplingParams: true, jsonSchema: "advisory", maxStrictSchemaBytes: null,
    toolFallback: true, tools: true, streaming: true, vision: false, effort: [],
    reasoningDefault: "off", promptCacheMinTokens: null,
  },
});

const options = { requestId: "t", signal: new AbortController().signal, reasoningBudgetGuard: true };
const user = [{ role: "user" as const, content: "hi" }];
const run = (body: OpenAIChatRequest, extra: Record<string, unknown> = {}) => {
  const { log, lines } = capturing();
  normalizeChatRequest(body, { ...options, ...extra, log });
  return routeEvent(lines);
};

// ------------------------------------------------------------- log escaping

describe("log sanitisation", () => {
  test("a newline in a value cannot forge a second log line", () => {
    const lines: string[] = [];
    const spy = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      createLogger({ logLevel: "info" }).info("request failed", {
        message: 'unknown model "gpt-4\nrequest failed  status=200 code=ok"',
      });
    } finally {
      console.log = spy;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("\\n");
    expect(lines[0]).not.toContain("\n");
  });

  test("escapes control characters and ANSI without discarding them", () => {
    expect(sanitize("a[31mred\tb\rc")).toBe("a\\x1b[31mred\\tb\\rc");
  });

  test("caps a long value rather than flooding the line", () => {
    const out = sanitize("x".repeat(600));
    expect(out.length).toBeLessThan(600);
    expect(out).toContain("[+88 chars]");
  });

  test("leaves ordinary text alone", () => {
    expect(sanitize("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");
  });

  test("escapes Unicode line separators, which JS itself treats as newlines", () => {
    const ls = String.fromCharCode(0x2028);
    const ps = String.fromCharCode(0x2029);
    expect(sanitize(`a${ls}b${ps}c`)).toBe("a\\u2028b\\u2029c");
  });

  test("escapes bidi overrides that can visually reorder a line", () => {
    const rlo = String.fromCharCode(0x202e);
    expect(sanitize(`a${rlo}b`)).toBe("a\\u202eb");
  });

  test("a field key cannot forge a line either", () => {
    const lines = capture(() =>
      createLogger({ logLevel: "info" }).info("safe", { ["k\nforged=1"]: "v" }),
    );
    expect(lines).toHaveLength(1);
  });

  test("clips by code point, never splitting a surrogate pair", () => {
    const emoji = String.fromCodePoint(0x1f600);
    const out = sanitize("x".repeat(511) + emoji + "tail");
    expect(out).toContain(emoji);
    // A lone high surrogate would be an unpaired D800-DBFF code unit.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false);
  });

  test("leaves ordinary multibyte model names intact", () => {
    expect(sanitize("café/模型")).toBe("café/模型");
  });
});

describe("redaction", () => {
  test("still catches this proxy's own credential shapes", () => {
    expect(redact("sk-ant-oat01-aaaaaaaaaaaa")).toBe("[REDACTED]");
    expect(redact("sk-or-v1-aaaaaaaaaaaa")).toBe("[REDACTED]");
  });

  test("catches third-party tokens a caller could route through a log line", () => {
    expect(redact(`ghp_${"a".repeat(36)}`)).toBe("[REDACTED]");
    expect(redact("AKIA0123456789ABCDEF")).toBe("[REDACTED]");
    expect(redact("password=hunter2")).toBe("password=[REDACTED]");
  });

  test("catches a token glued to surrounding word characters", () => {
    // `\b` would fail here, and this is precisely the shape a caller controls.
    expect(redact(`xxx ghp_${"a".repeat(36)}`)).toBe("xxx [REDACTED]");
    expect(redact(`xxxghp_${"a".repeat(36)}`)).toBe("xxx[REDACTED]");
  });

  test("redacts before clipping, so a long value cannot smuggle a token tail", () => {
    const lines = capture(() =>
      createLogger({ logLevel: "info" }).info("clip", {
        blob: `${"x".repeat(492)} ghp_${"a".repeat(36)}`,
      }),
    );
    expect(lines[0]).toContain("[REDACTED]");
    expect(lines[0]).not.toContain("ghp_");
  });

  test("keeps the key visible when redacting an assignment", () => {
    expect(redact("access_token=hunter2")).toBe("access_token=[REDACTED]");
    expect(redact('{"token":"hunter2"}')).toBe('{"token":"[REDACTED]"}');
  });

  test("does not redact this proxy's own token counters", () => {
    expect(redact("max_tokens=4096")).toBe("max_tokens=4096");
    expect(redact("prompt_tokens=12 completion_tokens=8")).toBe("prompt_tokens=12 completion_tokens=8");
  });

  test("does not fire on a short non-secret value", () => {
    expect(redact("token=42")).toBe("token=42");
  });
});

// ------------------------------------------------------------- route events

describe("route event", () => {
  test("is silent below debug level", () => {
    const lines: string[] = [];
    const spy = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      normalizeChatRequest({ model: "anthropic/claude-opus-5", messages: user }, {
        ...options,
        log: createLogger({ logLevel: "info" }),
      });
    } finally {
      console.log = spy;
    }
    expect(lines.filter((l) => l.startsWith("route"))).toHaveLength(0);
  });

  test("reports the catalogue default when nothing is pinned", () => {
    const event = run({ model: "anthropic/claude-opus-5", messages: user });
    expect(event["outcome"]).toBe("resolved");
    expect(event["decision"]).toBe("catalogDefault");
    expect(event["pin"]).toBe("none");
    expect(event["metered"]).toBe(false);
  });

  test("distinguishes an omitted model from an explicit one", () => {
    const event = run({ messages: user } as OpenAIChatRequest, {
      defaultModel: "anthropic/claude-opus-5",
    });
    expect(event["decision"]).toBe("missingModelDefault");
    // The client named nothing, so claiming it requested the default would be
    // a lie the operator has no way to detect.
    expect(event["requested_model"]).toBe("<omitted>");
    expect(event["route_input"]).toBe("anthropic/claude-opus-5");
    expect(event["resolved_model"]).toBe("anthropic/claude-opus-5");

    const explicit = run({ model: "anthropic/claude-opus-5", messages: user }, {
      defaultModel: "anthropic/claude-opus-5",
    });
    expect(explicit["decision"]).toBe("catalogDefault");
    expect(explicit["requested_model"]).toBe("anthropic/claude-opus-5");
    expect(explicit["route_input"]).toBeUndefined();
  });

  test("names the model-prefix channel", () => {
    const event = run({ model: "openrouter:anthropic/claude-sonnet-5", messages: user });
    expect(event["decision"]).toBe("modelPrefix");
    expect(event["pin"]).toBe("modelPrefix");
    expect(event["metered"]).toBe(true);
    expect(event["metered_fallback"]).toBe(false);
  });

  test("separates the header channel from the body channel", () => {
    const viaHeader = run({ model: "z-ai/glm-5.2", messages: user }, { headerProvider: "openrouter" });
    expect(viaHeader["decision"]).toBe("providerOrder");
    expect(viaHeader["pin"]).toBe("providerHeader");

    const viaBody = run({
      model: "z-ai/glm-5.2",
      messages: user,
      provider: { order: ["openrouter"] },
    } as OpenAIChatRequest);
    expect(viaBody["decision"]).toBe("providerOrder");
    expect(viaBody["pin"]).toBe("providerBody");
  });

  test("separates a missed preference from no preference at all", () => {
    const event = run({ model: "anthropic/claude-opus-5", messages: user }, { headerProvider: "zai" });
    // Asked for zai, which cannot serve Opus, and fell back.
    expect(event["decision"]).toBe("preferenceFallback");
    expect(event["pin"]).toBe("none");
  });

  test("flags an automatic metered fallback distinctly from an explicit one", () => {
    const explicit = run({ model: "openrouter:anthropic/claude-sonnet-5", messages: user });
    expect(explicit["metered"]).toBe(true);
    expect(explicit["metered_fallback"]).toBe(false);

    // Uncatalogued locally, but present in the live OpenRouter catalogue: this
    // is the branch where the caller is billed *because nothing else could
    // serve it*, which is the one an operator most needs told apart.
    seedCatalog([meteredEntry("some-lab/some-model")]);
    try {
      const automatic = run({ model: "some-lab/some-model", messages: user });
      expect(automatic["decision"]).toBe("meteredCatalogFallback");
      expect(automatic["metered"]).toBe(true);
      expect(automatic["metered_fallback"]).toBe(true);
    } finally {
      resetCatalog();
    }
  });

  test("reports an OpenRouter passthrough as its own decision", () => {
    const event = run({ model: "openrouter:some-lab/never-catalogued", messages: user });
    expect(event["decision"]).toBe("openrouterPassthrough");
    expect(event["pin"]).toBe("modelPrefix");
    expect(event["metered"]).toBe(true);
    expect(event["metered_fallback"]).toBe(false);
  });

  test("records the substituted model when the request was unservable", () => {
    const event = run({ model: "totally-made-up/model", messages: user }, {
      meteredAvailable: false,
      defaultModel: "anthropic/claude-opus-5",
      substituteUnknownModels: true,
    });
    expect(event["decision"]).toBe("defaultSubstitution");
    expect(event["substituted_for"]).toBe("totally-made-up/model");
  });

  test("logs a failure with a structured reason, never the raw message", () => {
    const { log, lines } = capturing();
    expect(() =>
      normalizeChatRequest({ model: "nonsense/nonsense", messages: user }, {
        ...options,
        meteredAvailable: false,
        log,
      }),
    ).toThrow();

    const event = routeEvent(lines);
    expect(event["outcome"]).toBe("error");
    expect(event["failure"]).toBe("unknownModelNoFallback");
    // The thrown message interpolates the caller's model string; the event
    // must not carry it, or the enum buys nothing.
    expect(Object.keys(event)).not.toContain("message");
  });

  test("names an unknown model behind a provider prefix", () => {
    const { log, lines } = capturing();
    expect(() =>
      normalizeChatRequest({ model: "zai:not-a-real-model", messages: user }, { ...options, log }),
    ).toThrow();
    const event = routeEvent(lines);
    expect(event["outcome"]).toBe("error");
    expect(event["failure"]).toBe("unknownPrefixedModel");
  });

  test("distinguishes the two ways a model can be unroutable", () => {
    const { log, lines } = capturing();
    expect(() =>
      normalizeChatRequest({ model: "zai:anthropic/claude-opus-5", messages: user }, { ...options, log }),
    ).toThrow();
    expect(routeEvent(lines)["failure"]).toBe("prefixProviderUnavailable");

    const exhausted = capturing();
    expect(() =>
      normalizeChatRequest(
        { model: "anthropic/claude-opus-5", messages: user, provider: { only: ["zai"] } } as OpenAIChatRequest,
        { ...options, log: exhausted.log },
      ),
    ).toThrow();
    expect(routeEvent(exhausted.lines)["failure"]).toBe("providerOrderExhausted");
  });

  test("carries the request id and dialect for correlation", () => {
    const { log, lines } = capturing();
    normalizeAnthropicRequest(
      { model: "anthropic/claude-opus-5", messages: user, max_tokens: 16 } as never,
      { ...options, requestId: "msg_abc", log },
    );
    const event = routeEvent(lines);
    expect(event["request_id"]).toBe("msg_abc");
    expect(event["dialect"]).toBe("anthropic");
  });

  test("a hostile model id reaches the event escaped, not raw", () => {
    const event = run({ model: "openrouter:evil\nroute  outcome=resolved", messages: user });
    // The wrapper emits the raw string; the sink is what makes it safe.
    expect(String(event["requested_model"])).toContain("\n");
    expect(sanitize(String(event["requested_model"]))).not.toContain("\n");
  });
});

// -------------------------------------------------- resolver stays loggerless

describe("resolveRoute purity", () => {
  test("still resolves without any logger and reports its decision", () => {
    expect(resolveRoute("anthropic/claude-opus-5").decision).toBe("catalogDefault");
    expect(resolveRoute("openrouter:mistralai/mistral-large").decision).toBe("openrouterPassthrough");
  });
});
