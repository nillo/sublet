import { afterEach, describe, expect, test } from "bun:test";
import { completeWithCooldown, sseWriter, streamWithCooldown } from "../src/server.ts";
import { activeCooldown, recordCooldown, resetCooldownCache } from "../src/runtime/cooldown.ts";
import { quotaExhausted, rateLimited } from "../src/errors.ts";
import { Limiter } from "../src/runtime/limiter.ts";
import { emptyUsage } from "../src/backends/types.ts";
import type { Backend, CompletionDelta, CompletionRequest, CompletionResult } from "../src/backends/types.ts";
import type { ServerResponse } from "node:http";

/**
 * Regression: the streaming paths never recorded or cleared a cooldown.
 *
 * `noteFailure` and `clearCooldown` were inlined in each handler's non-streaming
 * branch only. A 429 or 402 raised mid-stream was therefore forgotten, and a
 * clean stream never lifted an earlier cooldown — so the persisted-cooldown
 * behaviour did nothing for streaming clients, which is most agent clients.
 *
 * Both branches now route through one pair of helpers, which is also why this
 * file tests the helpers rather than each call site.
 */
const request = { model: { id: "x" } } as unknown as CompletionRequest;

function stubBackend(over: Partial<Backend>): Backend {
  return {
    id: "zai",
    label: "z.ai",
    complete: async () => ({ text: "", toolCalls: [], finishReason: "stop", usage: emptyUsage(), upstreamModel: "m" }) as CompletionResult,
    stream: async function* () { yield { type: "finish", finishReason: "stop", usage: emptyUsage(), upstreamModel: "m" } as CompletionDelta; },
    health: async () => ({ ok: true, detail: "" }),
    ...over,
  } as Backend;
}

async function drain(iterable: AsyncIterable<CompletionDelta>): Promise<void> {
  for await (const _ of iterable) { /* consume */ }
}

afterEach(() => resetCooldownCache());

describe("streaming records cooldowns", () => {
  test("a quota error raised mid-stream is remembered", async () => {
    const backend = stubBackend({
      stream: async function* () {
        yield { type: "text", text: "partial" } as CompletionDelta;
        throw quotaExhausted("z.ai", 18_000);
      },
    });

    await expect(drain(streamWithCooldown(backend, request))).rejects.toThrow();
    expect(activeCooldown("zai")).not.toBeNull();
  });

  test("a rate limit raised before the first delta is remembered", async () => {
    const backend = stubBackend({
      stream: async function* () { throw rateLimited("z.ai", 30); },
    });

    await expect(drain(streamWithCooldown(backend, request))).rejects.toThrow();
    expect(activeCooldown("zai")).not.toBeNull();
  });

  test("a stream that runs to completion clears an earlier cooldown", async () => {
    recordCooldown("zai", "rate_limit", 60, "earlier failure");
    expect(activeCooldown("zai")).not.toBeNull();

    await drain(streamWithCooldown(stubBackend({}), request));
    expect(activeCooldown("zai")).toBeNull();
  });

  test("a stream abandoned by the caller does not clear the cooldown", async () => {
    // Only a completed stream is evidence the backend is healthy again; a caller
    // that disconnects after one delta has proved nothing.
    recordCooldown("zai", "rate_limit", 60, "earlier failure");
    const iterator = streamWithCooldown(
      stubBackend({ stream: async function* () { yield { type: "text", text: "a" } as CompletionDelta; } }),
      request,
    )[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.(undefined);
    expect(activeCooldown("zai")).not.toBeNull();
  });
});

describe("non-streaming keeps the behaviour it already had", () => {
  test("a failure is recorded and a success clears", async () => {
    const limiter = new Limiter(2);
    const failing = stubBackend({ complete: async () => { throw rateLimited("z.ai", 30); } });

    await expect(completeWithCooldown(limiter, failing, request)).rejects.toThrow();
    expect(activeCooldown("zai")).not.toBeNull();

    await completeWithCooldown(limiter, stubBackend({}), request);
    expect(activeCooldown("zai")).toBeNull();
  });
});

describe("SSE backpressure", () => {
  test("the writer waits for drain when the socket is full", async () => {
    let drainListener: (() => void) | null = null;
    let resolved = false;
    const res = {
      write: () => false,
      once: (event: string, listener: () => void) => { if (event === "drain") drainListener = listener; },
    } as unknown as ServerResponse;

    const pending = sseWriter(res)("data: x\n\n").then(() => { resolved = true; });
    await Promise.resolve();
    // Still buffered upstream: without honouring this, a slow reader lets the
    // proxy accumulate the whole response in memory.
    expect(resolved).toBe(false);

    drainListener!();
    await pending;
    expect(resolved).toBe(true);
  });

  test("a write the socket accepts does not wait", async () => {
    const res = { write: () => true, once: () => {} } as unknown as ServerResponse;
    await sseWriter(res)("data: x\n\n");
  });
});
