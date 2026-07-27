import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { OpenAICompatibleBackend } from "../src/backends/openai-compatible.ts";
import { MODELS } from "../src/catalog/models.ts";
import type { CompletionDelta, CompletionRequest } from "../src/backends/types.ts";
import type { ModelEntry } from "../src/catalog/models.ts";

/**
 * Regression: streaming a `json_schema` request against an advisory backend
 * leaked the proxy's own tool call to the client.
 *
 * Advisory backends (z.ai, Grok) do not honour `response_format`, so a schema is
 * routed through a forced `emit_structured_response` call. `complete()` unwrapped
 * that back into text; `stream()` did not, and yielded the tool-call deltas
 * verbatim. Measured against z.ai before the fix: one tool-call delta and
 * `content: ''` — a client that asked for JSON got an empty message plus a call
 * to a tool it had never declared.
 */
let upstream: Server | null = null;

/** Serve a fixed SSE script, so the assertions are about our translation only. */
function fakeUpstream(frames: unknown[]): Promise<string> {
  return new Promise((resolve) => {
    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    upstream.listen(0, "127.0.0.1", () => {
      const { port } = upstream!.address() as { port: number };
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function backendAt(baseUrl: string): OpenAICompatibleBackend {
  return new OpenAICompatibleBackend({
    id: "zai",
    label: "z.ai",
    baseUrl,
    auth: async () => ({ token: "test", headers: {} }),
    healthModel: "glm-5.2",
  });
}

/** glm-5.2: jsonSchema "advisory" + toolFallback, i.e. the rung-2 path. */
const advisoryModel = MODELS.find((m) => m.id === "z-ai/glm-5.2") as ModelEntry;

function request(overrides: Partial<CompletionRequest>): CompletionRequest {
  return {
    model: advisoryModel,
    system: null,
    messages: [{ role: "user", content: [{ type: "text", text: "City?" }] }],
    maxTokens: 256,
    stream: true,
    signal: new AbortController().signal,
    ...overrides,
  } as CompletionRequest;
}

const toolFrame = (name: string | undefined, args: string): unknown => ({
  choices: [{ delta: { tool_calls: [{ index: 0, ...(name ? { id: "c1", function: { name, arguments: args } } : { function: { arguments: args } }) }] } }],
});

async function collect(iterable: AsyncIterable<CompletionDelta>): Promise<CompletionDelta[]> {
  const out: CompletionDelta[] = [];
  for await (const delta of iterable) out.push(delta);
  return out;
}

afterEach(() => {
  upstream?.close();
  upstream = null;
});

describe("streaming an advisory json_schema request", () => {
  const schema = {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  };

  test("unwraps the forced structured tool call into text", async () => {
    // Arguments arrive split, as they really do — a partial JSON delta is not
    // JSON, so they must be accumulated rather than forwarded piecemeal.
    const url = await fakeUpstream([
      toolFrame("emit_structured_response", '{"city"'),
      toolFrame(undefined, ': "Utrecht"}'),
      { choices: [{ finish_reason: "tool_calls" }] },
    ]);

    const deltas = await collect(backendAt(url).stream(request({
      responseFormat: { type: "json_schema", name: "c", strict: true, schema },
    })));

    expect(deltas.filter((d) => d.type === "tool_call")).toHaveLength(0);
    const text = deltas.filter((d) => d.type === "text").map((d) => (d as { text: string }).text).join("");
    expect(JSON.parse(text)).toEqual({ city: "Utrecht" });

    // The turn produced what was asked for, so it is a normal completion —
    // "tool_calls" would describe a call the caller never made and cannot act on.
    const finish = deltas.find((d) => d.type === "finish") as { finishReason: string };
    expect(finish.finishReason).toBe("stop");
  });

  test("a caller-declared tool still streams through untouched", async () => {
    // The fix must not swallow real tool calls: without a json_schema request
    // there is no structured tool, so nothing may be unwrapped.
    const url = await fakeUpstream([
      toolFrame("get_weather", '{"city": "Utrecht"}'),
      { choices: [{ finish_reason: "tool_calls" }] },
    ]);

    const deltas = await collect(backendAt(url).stream(request({
      tools: [{ name: "get_weather", description: "Look up weather", parameters: schema }],
    })));

    const calls = deltas.filter((d) => d.type === "tool_call") as Array<{ name?: string }>;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("get_weather");
    expect(deltas.filter((d) => d.type === "text")).toHaveLength(0);
  });

  test("plain streaming text is unaffected", async () => {
    const url = await fakeUpstream([
      { choices: [{ delta: { content: "alpha " } }] },
      { choices: [{ delta: { content: "beta" } }] },
      { choices: [{ finish_reason: "stop" }] },
    ]);

    const deltas = await collect(backendAt(url).stream(request({})));
    const text = deltas.filter((d) => d.type === "text").map((d) => (d as { text: string }).text).join("");
    expect(text).toBe("alpha beta");
    expect(deltas.filter((d) => d.type === "tool_call")).toHaveLength(0);
  });
});
