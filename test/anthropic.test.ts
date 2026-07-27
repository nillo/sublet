/**
 * Anthropic dialect: ingress normalisation, response shaping, SSE assembly.
 *
 * Claude Code and Cline parse this stream strictly, so the event ordering and
 * block-index bookkeeping are asserted rather than assumed.
 */

import { describe, expect, test } from "bun:test";
import { normalizeAnthropicRequest } from "../src/anthropic/ingress.ts";
import {
  AnthropicStreamAssembler, anthropicErrorType, anthropicModelsResponse, buildAnthropicResponse,
} from "../src/anthropic/respond.ts";
import { resolveModel } from "../src/catalog/models.ts";
import { ProxyError } from "../src/errors.ts";
import { emptyUsage, type CompletionResult } from "../src/backends/types.ts";

const options = { requestId: "msg_test", signal: new AbortController().signal, reasoningBudgetGuard: true };
const run = (body: Record<string, unknown>) => normalizeAnthropicRequest(body, options);

describe("ingress", () => {
  test("hoists a string system prompt", () => {
    const { request } = run({
      model: "opus", max_tokens: 100, system: "Be terse.",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(request.system).toBe("Be terse.");
  });

  test("flattens system given as text blocks", () => {
    const { request } = run({
      model: "opus", max_tokens: 100,
      system: [{ type: "text", text: "One." }, { type: "text", text: "Two." }],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(request.system).toBe("One.\n\nTwo.");
  });

  test("string content becomes a text part", () => {
    const { request } = run({ model: "opus", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(request.messages[0]?.content).toEqual([{ type: "text", text: "hi" }]);
  });

  test("tool_use blocks become tool calls on the assistant turn", () => {
    const { request } = run({
      model: "opus", max_tokens: 100,
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
      ],
    });
    expect(request.messages[1]?.toolCalls?.[0]).toEqual({
      id: "toolu_1", name: "get_weather", arguments: { city: "Paris" },
    });
  });

  test("tool_result in a user turn becomes its own tool message", () => {
    // The dialects disagree here: Anthropic nests the result inside a user turn,
    // our internal shape gives it a dedicated role.
    const { request } = run({
      model: "opus", max_tokens: 100,
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "18C" }] },
      ],
    });
    const last = request.messages[request.messages.length - 1];
    expect(last?.role).toBe("tool");
    expect(last?.toolCallId).toBe("toolu_1");
    expect(last?.content[0]).toEqual({ type: "text", text: "18C" });
  });

  test("base64 image sources become data URLs", () => {
    const { request } = run({
      model: "opus", max_tokens: 100,
      messages: [{
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
      }],
    });
    expect(request.messages[0]?.content[0]).toEqual({ type: "image", url: "data:image/png;base64,AAAA" });
  });

  test("thinking:disabled is an explicit reasoning opt-out", () => {
    const { request } = run({
      model: "opus", max_tokens: 100, thinking: { type: "disabled" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(request.reasoningEnabled).toBe(false);
  });

  test("output_config.effort maps through and clamps", () => {
    const { request } = run({
      model: "x-ai/grok-4.5", max_tokens: 100, output_config: { effort: "max" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(request.effort).toBe("high"); // grok tops out at high
  });

  test("tool_choice dialect maps onto ours", () => {
    const any = run({
      model: "opus", max_tokens: 100, tool_choice: { type: "any" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(any.request.toolChoice).toEqual({ type: "required" });
    const specific = run({
      model: "opus", max_tokens: 100, tool_choice: { type: "tool", name: "f" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(specific.request.toolChoice).toEqual({ type: "tool", name: "f" });
  });

  test("server-side tool definitions without a schema are skipped", () => {
    // We cannot execute web_search/bash, so forwarding them would be junk.
    const { request } = run({
      model: "opus", max_tokens: 100,
      tools: [
        { type: "web_search_20260209", name: "web_search" },
        { name: "f", description: "d", input_schema: { type: "object", properties: {} } },
      ],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(request.tools).toHaveLength(1);
    expect(request.tools?.[0]?.name).toBe("f");
  });

  test("routes to any backend, not just Anthropic", () => {
    // The point of the ingress: Claude Code talking to z.ai.
    const { request } = run({ model: "z-ai/glm-5.2", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(request.model.backend).toBe("zai");
  });

  test("drops sampling params the target model rejects", () => {
    const { droppedParams } = run({
      model: "opus", max_tokens: 100, temperature: 0.5,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(droppedParams).toContain("temperature");
  });

  test("rejects an unknown model and an empty conversation", () => {
    expect(() => run({ model: "nope", max_tokens: 10, messages: [{ role: "user", content: "x" }] })).toThrow(ProxyError);
    expect(() => run({ model: "opus", max_tokens: 10, messages: [] })).toThrow(ProxyError);
  });
});

describe("response shaping", () => {
  const model = resolveModel("anthropic/claude-opus-5")!;
  const base: CompletionResult = {
    text: "hello", toolCalls: [], finishReason: "stop",
    usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 30, cacheWriteTokens: 10, reasoningTokens: 0 },
    upstreamModel: "claude-opus-5",
  };

  test("emits the Anthropic message envelope", () => {
    const response = buildAnthropicResponse(base, { id: "msg_1", model });
    expect(response["type"]).toBe("message");
    expect(response["role"]).toBe("assistant");
    expect(response["content"]).toEqual([{ type: "text", text: "hello" }]);
    expect(response["stop_reason"]).toBe("end_turn");
  });

  test("splits prompt tokens into Anthropic's three fields", () => {
    // Ours is an inclusive total; Anthropic wants input/cache_read/cache_write
    // to sum to it, so a client's own accounting adds up.
    const usage = buildAnthropicResponse(base, { id: "m", model })["usage"] as Record<string, number>;
    expect(usage["input_tokens"]).toBe(60);
    expect(usage["cache_read_input_tokens"]).toBe(30);
    expect(usage["cache_creation_input_tokens"]).toBe(10);
    const total = (usage["input_tokens"] ?? 0) + (usage["cache_read_input_tokens"] ?? 0) +
      (usage["cache_creation_input_tokens"] ?? 0);
    expect(total).toBe(100);
  });

  test("maps finish reasons onto Anthropic stop reasons", () => {
    const stop = (finishReason: CompletionResult["finishReason"]) =>
      buildAnthropicResponse({ ...base, finishReason }, { id: "m", model })["stop_reason"];
    expect(stop("length")).toBe("max_tokens");
    expect(stop("tool_calls")).toBe("tool_use");
    expect(stop("content_filter")).toBe("refusal");
    expect(stop("stop")).toBe("end_turn");
  });

  test("renders tool calls as tool_use blocks", () => {
    const response = buildAnthropicResponse(
      { ...base, text: "", toolCalls: [{ id: "toolu_1", name: "f", arguments: { a: 1 } }], finishReason: "tool_calls" },
      { id: "m", model },
    );
    expect(response["content"]).toEqual([{ type: "tool_use", id: "toolu_1", name: "f", input: { a: 1 } }]);
  });

  test("models list uses the Anthropic shape, not OpenRouter's", () => {
    const response = anthropicModelsResponse([model]) as { data: Array<Record<string, unknown>>; has_more: boolean };
    expect(response.has_more).toBe(false);
    expect(response.data[0]?.["type"]).toBe("model");
    expect(response.data[0]?.["display_name"]).toBe("Claude Opus 5");
    expect(response.data[0]?.["pricing"]).toBeUndefined();
  });

  test("status codes map onto Anthropic error types", () => {
    expect(anthropicErrorType(400)).toBe("invalid_request_error");
    expect(anthropicErrorType(401)).toBe("authentication_error");
    expect(anthropicErrorType(429)).toBe("rate_limit_error");
    expect(anthropicErrorType(402)).toBe("billing_error");
    expect(anthropicErrorType(503)).toBe("overloaded_error");
  });
});

describe("SSE assembly", () => {
  const model = resolveModel("anthropic/claude-opus-5")!;
  const types = (sse: string): string[] =>
    sse.split("\n").filter((l) => l.startsWith("event: ")).map((l) => l.slice(7));

  test("produces the exact event sequence clients expect", () => {
    const assembler = new AnthropicStreamAssembler({ id: "msg_1", model });
    let out = assembler.start(emptyUsage());
    out += assembler.text("alpha ");
    out += assembler.text("beta");
    out += assembler.finish("stop", { ...emptyUsage(), completionTokens: 5 });

    expect(types(out)).toEqual([
      "message_start", "content_block_start", "content_block_delta",
      "content_block_delta", "content_block_stop", "message_delta", "message_stop",
    ]);
  });

  test("opens the text block once, not per delta", () => {
    const assembler = new AnthropicStreamAssembler({ id: "m", model });
    const out = assembler.start(emptyUsage()) + assembler.text("a") + assembler.text("b") + assembler.text("c");
    expect(types(out).filter((t) => t === "content_block_start")).toHaveLength(1);
  });

  test("closes text before opening a tool block, and indexes them in order", () => {
    const assembler = new AnthropicStreamAssembler({ id: "m", model });
    let out = assembler.start(emptyUsage());
    out += assembler.text("thinking out loud");
    out += assembler.toolCall(0, "toolu_1", "get_weather", '{"city":');
    out += assembler.toolCall(0, undefined, undefined, '"Paris"}');
    out += assembler.finish("tool_calls", emptyUsage());

    const sequence = types(out);
    // The text block must be stopped before the tool block starts.
    expect(sequence.indexOf("content_block_stop")).toBeLessThan(sequence.lastIndexOf("content_block_start"));

    const indices = out.split("\n")
      .filter((l) => l.startsWith("data: ") && l.includes("content_block_start"))
      .map((l) => (JSON.parse(l.slice(6)) as { index: number }).index);
    expect(indices).toEqual([0, 1]);
  });

  test("a second delta for the same tool does not reopen its block", () => {
    const assembler = new AnthropicStreamAssembler({ id: "m", model });
    const out = assembler.start(emptyUsage()) +
      assembler.toolCall(0, "t1", "f", "{") + assembler.toolCall(0, undefined, undefined, "}");
    expect(types(out).filter((t) => t === "content_block_start")).toHaveLength(1);
  });

  test("message_delta carries the stop reason and output tokens", () => {
    const assembler = new AnthropicStreamAssembler({ id: "m", model });
    const out = assembler.finish("length", { ...emptyUsage(), completionTokens: 42 });
    const line = out.split("\n").find((l) => l.startsWith("data: ") && l.includes("message_delta"))!;
    const payload = JSON.parse(line.slice(6)) as { delta: { stop_reason: string }; usage: { output_tokens: number } };
    expect(payload.delta.stop_reason).toBe("max_tokens");
    expect(payload.usage.output_tokens).toBe(42);
  });
});

describe("streaming usage accounting", () => {
  // Regression: message_start must precede any content and therefore precedes
  // knowing the prompt size, so it advertises zero input tokens. message_delta
  // used to carry only output_tokens, leaving that zero standing for the whole
  // turn — an Anthropic-dialect streaming client saw a free request, and any
  // spend cap computed from it saw nothing to count.
  test("message_delta reports input tokens, not only output", () => {
    const assembler = new AnthropicStreamAssembler({
      id: "msg_test",
      model: resolveModel("anthropic/claude-haiku-4.5")!,
    } as never);

    assembler.start({ promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
    const tail = assembler.finish("stop", {
      promptTokens: 1200, completionTokens: 42, cachedTokens: 300, cacheWriteTokens: 100, reasoningTokens: 0,
    });

    const delta = tail.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)))
      .find((e) => e.type === "message_delta");

    expect(delta.usage.output_tokens).toBe(42);
    // 1200 total, of which 300 cache reads and 100 cache writes.
    expect(delta.usage.input_tokens).toBe(800);
    expect(delta.usage.cache_read_input_tokens).toBe(300);
    expect(delta.usage.cache_creation_input_tokens).toBe(100);
  });
});

describe("mixed content in one user turn", () => {
  // A tool result becomes its own message in the internal shape, so anything
  // accumulated before it must be flushed ahead of it. Emitting parts after the
  // loop put text before results it was written after, inverting an order that
  // carries meaning: `[tool_result, "now do X"]` is an instruction that follows
  // the result, not one that precedes it.
  test("a tool_result followed by text keeps that order", () => {
    const { request } = normalizeAnthropicRequest({
      model: "anthropic/claude-haiku-4.5",
      max_tokens: 128,
      messages: [
        { role: "user", content: "Weather in Utrecht?" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "w", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "14C" },
            { type: "text", text: "Now compare that with Berlin." },
          ],
        },
      ],
    } as never, { requestId: "r", signal: new AbortController().signal } as never);

    const tail = request.messages.slice(-2);
    expect(tail[0]?.role).toBe("tool");
    expect(tail[0]?.content[0]).toMatchObject({ type: "text", text: "14C" });
    expect(tail[1]?.role).toBe("user");
    expect(tail[1]?.content[0]).toMatchObject({ type: "text", text: "Now compare that with Berlin." });
  });

  test("text before a tool_result also keeps its place", () => {
    const { request } = normalizeAnthropicRequest({
      model: "anthropic/claude-haiku-4.5",
      max_tokens: 128,
      messages: [
        { role: "user", content: "Go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "w", input: {} }] },
        {
          role: "user",
          content: [
            { type: "text", text: "Here is what I found:" },
            { type: "tool_result", tool_use_id: "t1", content: "14C" },
          ],
        },
      ],
    } as never, { requestId: "r", signal: new AbortController().signal } as never);

    const tail = request.messages.slice(-2);
    expect(tail[0]?.role).toBe("user");
    expect(tail[0]?.content[0]).toMatchObject({ text: "Here is what I found:" });
    expect(tail[1]?.role).toBe("tool");
  });
});
