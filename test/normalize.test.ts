/**
 * Tier 1 — request normalisation.
 *
 * The two behaviours worth locking down are the ones a future change would most
 * plausibly "clean up" and thereby break: silently dropping sampling params,
 * and raising max_tokens when reasoning shares the budget.
 */

import { describe, expect, test } from "bun:test";
import { normalizeChatRequest } from "../src/openai/normalize.ts";
import { ProxyError } from "../src/errors.ts";
import type { OpenAIChatRequest } from "../src/openai/types.ts";

const options = { requestId: "test", signal: new AbortController().signal, reasoningBudgetGuard: true };
const run = (body: OpenAIChatRequest, over: Partial<typeof options> = {}) =>
  normalizeChatRequest(body, { ...options, ...over });

const user = (text: string) => [{ role: "user" as const, content: text }];

describe("sampling parameters", () => {
  test("drops temperature for models that reject it, without erroring", () => {
    // Opus 5 answers 400 "`temperature` is deprecated for this model". Real
    // clients set a default temperature; erroring would break all of them.
    const { request, droppedParams } = run({
      model: "anthropic/claude-opus-5", messages: user("hi"), temperature: 0.2, top_p: 0.9,
    });
    expect(request.temperature).toBeUndefined();
    expect(request.topP).toBeUndefined();
    expect(droppedParams).toContain("temperature");
    expect(droppedParams).toContain("top_p");
  });

  test("forwards temperature for models that accept it", () => {
    const { request, droppedParams } = run({
      model: "anthropic/claude-haiku-4.5", messages: user("hi"), temperature: 0.2,
    });
    expect(request.temperature).toBe(0.2);
    expect(droppedParams).toHaveLength(0);
  });
});

describe("reasoning budget guard", () => {
  test("raises a small max_tokens on models where reasoning shares the budget", () => {
    // GLM-5.2 spent 24 of 27 completion tokens reasoning about "Reply with
    // exactly: OK", and at max_tokens 32 returned 200 with empty content.
    const { request, adjustedMaxTokens } = run({
      model: "z-ai/glm-5.2", messages: user("hi"), max_tokens: 32,
    });
    expect(request.maxTokens).toBeGreaterThanOrEqual(1024);
    expect(adjustedMaxTokens).toBe(request.maxTokens);
  });

  test("leaves a generous budget alone", () => {
    const { request, adjustedMaxTokens } = run({
      model: "z-ai/glm-5.2", messages: user("hi"), max_tokens: 8000,
    });
    expect(request.maxTokens).toBe(8000);
    expect(adjustedMaxTokens).toBeNull();
  });

  test("can be turned off", () => {
    const { request, adjustedMaxTokens } = run(
      { model: "z-ai/glm-5.2", messages: user("hi"), max_tokens: 32 },
      { reasoningBudgetGuard: false },
    );
    expect(request.maxTokens).toBe(32);
    expect(adjustedMaxTokens).toBeNull();
  });

  test("never exceeds the model's own output ceiling", () => {
    const { request } = run({ model: "z-ai/glm-5.2", messages: user("hi"), max_tokens: 999_999_999 });
    expect(request.maxTokens).toBeLessThanOrEqual(resolveMaxOutput("z-ai/glm-5.2"));
  });
});

function resolveMaxOutput(id: string): number {
  // Imported lazily to keep the assertion honest about the catalogue value.
  const { resolveModel } = require("../src/catalog/models.ts") as typeof import("../src/catalog/models.ts");
  return resolveModel(id)!.maxOutput;
}

describe("messages", () => {
  test("hoists system and developer turns out of the array", () => {
    const { request } = run({
      model: "opus",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "developer", content: "Prefer JSON." },
        { role: "user", content: "hi" },
      ],
    });
    expect(request.system).toBe("You are terse.\n\nPrefer JSON.");
    expect(request.messages).toHaveLength(1);
  });

  test("parses assistant tool calls and tool results", () => {
    const { request } = run({
      model: "opus",
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "18C" },
      ],
    });
    expect(request.messages[1]?.toolCalls?.[0]?.arguments).toEqual({ city: "Paris" });
    expect(request.messages[2]?.toolCallId).toBe("call_1");
  });

  test("keeps malformed tool arguments rather than rejecting the turn", () => {
    const { request } = run({
      model: "opus",
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{oops" } }] },
      ],
    });
    // The model produced this, not the caller — it is recoverable context.
    expect(request.messages[1]?.toolCalls?.[0]?.arguments["__unparsed_arguments"]).toBe("{oops");
  });

  test("accepts multimodal content parts", () => {
    const { request } = run({
      model: "opus",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "https://example.com/a.png" } },
        ],
      }],
    });
    expect(request.messages[0]?.content).toHaveLength(2);
    expect(request.messages[0]?.content[1]).toEqual({ type: "image", url: "https://example.com/a.png" });
  });

  test("rejects an empty conversation", () => {
    expect(() => run({ model: "opus", messages: [] })).toThrow(ProxyError);
  });

  test("rejects a missing model", () => {
    expect(() => run({ messages: user("hi") })).toThrow(ProxyError);
  });

  test("rejects an unknown model with a helpful message", () => {
    try {
      run({ model: "gpt-4-turbo", messages: user("hi") });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyError);
      expect((error as ProxyError).status).toBe(400);
      expect((error as ProxyError).message).toContain("anthropic/claude-opus-5");
    }
  });
});

describe("response_format and reasoning", () => {
  test("parses a json_schema request", () => {
    const { request } = run({
      model: "opus", messages: user("hi"),
      response_format: { type: "json_schema", json_schema: { name: "u", strict: true, schema: { type: "object" } } },
    });
    expect(request.responseFormat).toEqual({
      type: "json_schema", name: "u", strict: true, schema: { type: "object" },
    });
  });

  test("rejects json_schema with no schema", () => {
    expect(() =>
      run({ model: "opus", messages: user("hi"), response_format: { type: "json_schema", json_schema: { name: "u" } } }),
    ).toThrow(ProxyError);
  });

  test("accepts both the flat and nested reasoning-effort spellings", () => {
    expect(run({ model: "opus", messages: user("hi"), reasoning_effort: "high" }).request.effort).toBe("high");
    expect(run({ model: "opus", messages: user("hi"), reasoning: { effort: "medium" } }).request.effort).toBe("medium");
  });

  test("clamps an effort the model does not support", () => {
    // Grok tops out at "high"; asking for "max" should land there, not vanish.
    const { request, droppedParams } = run({ model: "x-ai/grok-4.5", messages: user("hi"), reasoning_effort: "max" });
    expect(request.effort).toBe("high");
    expect(droppedParams.some((p) => p.startsWith("reasoning.effort="))).toBe(true);
  });

  test("ignores unknown provider-specific fields", () => {
    // OpenRouter clients routinely send provider/transforms/plugins.
    expect(() =>
      run({
        model: "opus", messages: user("hi"),
        ...({ provider: { order: ["anthropic"] }, transforms: ["middle-out"], plugins: [] } as object),
      }),
    ).not.toThrow();
  });
});
