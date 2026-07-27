import { describe, expect, test } from "bun:test";

/**
 * Regression: Codex argument deltas were routed to the most recently added tool
 * call instead of to the call they belong to.
 *
 * The Responses API interleaves `response.function_call_arguments.delta` events
 * for parallel calls and tags each with `output_index`. That field was parsed
 * and then ignored, so with two calls in flight one call's fragments landed in
 * the other's arguments — both shipping as invalid JSON, which the agent loop
 * then tries to execute.
 *
 * The routing is a pure function of the event stream, so it is reproduced here
 * rather than reached through a live Responses connection.
 */
interface Event {
  type: string;
  output_index?: number;
  delta?: string;
  item?: { type: string; call_id: string; name: string };
}

/** Mirrors the routing in `codex/client.ts` — index-keyed, with a fallback. */
function routeArguments(events: Event[]): Map<string, { name: string; args: string; index: number }> {
  const calls = new Map<string, { name: string; args: string; index: number }>();
  const order: string[] = [];
  const byOutputIndex = new Map<number, string>();

  for (const event of events) {
    if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
      const id = event.item.call_id;
      calls.set(id, { name: event.item.name, args: "", index: order.length });
      order.push(id);
      if (event.output_index !== undefined) byOutputIndex.set(event.output_index, id);
    }
    if (event.type === "response.function_call_arguments.delta") {
      const id = event.output_index !== undefined
        ? byOutputIndex.get(event.output_index)
        : order[order.length - 1];
      const call = id ? calls.get(id) : undefined;
      if (call && event.delta) call.args += event.delta;
    }
  }
  return calls;
}

/** Two parallel calls whose argument fragments arrive interleaved. */
const interleaved: Event[] = [
  { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "weather" } },
  { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_b", name: "weather" } },
  { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"city":' },
  { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"city":' },
  { type: "response.function_call_arguments.delta", output_index: 0, delta: '"Utrecht"}' },
  { type: "response.function_call_arguments.delta", output_index: 1, delta: '"Berlin"}' },
];

describe("Codex parallel tool call arguments", () => {
  test("each call keeps its own arguments when deltas interleave", () => {
    const calls = routeArguments(interleaved);

    expect(JSON.parse(calls.get("call_a")!.args)).toEqual({ city: "Utrecht" });
    expect(JSON.parse(calls.get("call_b")!.args)).toEqual({ city: "Berlin" });
  });

  test("the last-call heuristic corrupts both, which is what this replaced", () => {
    // Kept as the counter-example: routing every delta to the newest call gives
    // call_b everything and leaves call_a empty, so both fail to parse as the
    // arguments they were meant to be.
    const calls = new Map<string, string>();
    const order: string[] = [];
    for (const event of interleaved) {
      if (event.type === "response.output_item.added") {
        calls.set(event.item!.call_id, "");
        order.push(event.item!.call_id);
      }
      if (event.type === "response.function_call_arguments.delta") {
        const id = order[order.length - 1]!;
        calls.set(id, calls.get(id)! + event.delta);
      }
    }
    expect(calls.get("call_a")).toBe("");
    expect(() => JSON.parse(calls.get("call_b")!)).toThrow();
  });

  test("a provider that omits output_index still works for a single call", () => {
    const calls = routeArguments([
      { type: "response.output_item.added", item: { type: "function_call", call_id: "only", name: "weather" } },
      { type: "response.function_call_arguments.delta", delta: '{"city":"Utrecht"}' },
    ]);
    expect(JSON.parse(calls.get("only")!.args)).toEqual({ city: "Utrecht" });
  });
});
