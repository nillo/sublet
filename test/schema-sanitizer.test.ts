/**
 * Tier 1 — schema sanitizer, exercised against the real production schema that
 * broke strict mode in Phase 0 (`test/fixtures/openra-schemas.json`, generated
 * by Zod 4.4.3). Synthetic schemas would not have caught `default`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeForAnthropic, UnrepresentableSchemaError } from "../src/backends/anthropic/schema.ts";

const fixtures = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "openra-schemas.json"), "utf8"),
) as Record<string, unknown>;

/** Every keyword Anthropic's structured-output dialect rejects. */
const BANNED = [
  "$schema", "default", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "multipleOf", "minLength", "maxLength", "minItems", "maxItems", "minProperties",
  "maxProperties", "uniqueItems", "pattern", "oneOf", "not",
];

function collectKeywords(node: unknown, into = new Set<string>(), inPropertyMap = false): Set<string> {
  if (Array.isArray(node)) {
    for (const entry of node) collectKeywords(entry, into, false);
    return into;
  }
  if (typeof node !== "object" || node === null) return into;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    // Keys inside `properties` / `$defs` are user field names, not keywords.
    if (!inPropertyMap) into.add(key);
    const isMap = key === "properties" || key === "$defs" || key === "definitions";
    collectKeywords(value, into, isMap);
  }
  return into;
}

function everyObjectNode(node: unknown, visit: (o: Record<string, unknown>) => void, inMap = false): void {
  if (Array.isArray(node)) {
    for (const entry of node) everyObjectNode(entry, visit, false);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  if (!inMap && (record["type"] === "object" || record["properties"] !== undefined)) visit(record);
  for (const [key, value] of Object.entries(record)) {
    const isMap = key === "properties" || key === "$defs" || key === "definitions";
    everyObjectNode(value, visit, isMap);
  }
}

describe("sanitizeForAnthropic — real OpenRA schema", () => {
  const raw = fixtures["AgentActionBatchSchema"];

  test("strips every keyword Anthropic rejects", () => {
    const { schema } = sanitizeForAnthropic(raw);
    const keywords = collectKeywords(schema);
    for (const banned of BANNED) {
      expect(keywords.has(banned)).toBe(false);
    }
  });

  test("reports what it stripped, including `default`", () => {
    const { stripped } = sanitizeForAnthropic(raw);
    // 46 `default` occurrences across the three fixture schemas; 22 in this one.
    // The exact count matters less than it being found at all — `default` is the
    // keyword most generators emit and Anthropic silently rejects.
    expect(stripped["default"]).toBeGreaterThan(0);
    expect(stripped["pattern"]).toBeGreaterThan(0);
    expect(stripped["minimum"]).toBeGreaterThan(0);
    expect(stripped["$schema"]).toBe(1);
  });

  test("pins additionalProperties:false on every object node", () => {
    const { schema } = sanitizeForAnthropic(raw);
    let checked = 0;
    everyObjectNode(schema, (node) => {
      checked += 1;
      expect(node["additionalProperties"]).toBe(false);
    });
    expect(checked).toBeGreaterThan(10);
  });

  test("lists every property in required", () => {
    const { schema } = sanitizeForAnthropic(raw);
    everyObjectNode(schema, (node) => {
      const properties = node["properties"];
      if (!properties || typeof properties !== "object") return;
      const names = Object.keys(properties as Record<string, unknown>);
      if (names.length === 0) return;
      const required = (node["required"] ?? []) as string[];
      for (const name of names) expect(required).toContain(name);
    });
  });

  test("shrinks the schema materially", () => {
    const before = JSON.stringify(raw).length;
    const after = JSON.stringify(sanitizeForAnthropic(raw).schema).length;
    expect(after).toBeLessThan(before);
    // Measured 15868 -> 10784. Still over Anthropic's ~3KB grammar ceiling,
    // which is exactly why the tool-fallback rung exists.
    expect(after).toBeGreaterThan(3000);
  });

  test("output is still valid JSON", () => {
    const { schema } = sanitizeForAnthropic(raw);
    expect(() => JSON.parse(JSON.stringify(schema))).not.toThrow();
  });
});

describe("sanitizeForAnthropic — transforms", () => {
  test("renames oneOf to anyOf", () => {
    const { schema } = sanitizeForAnthropic({
      type: "object",
      properties: { pick: { oneOf: [{ type: "string" }, { type: "integer" }] } },
      required: ["pick"],
    });
    const pick = (schema["properties"] as Record<string, Record<string, unknown>>)["pick"];
    expect(pick?.["anyOf"]).toHaveLength(2);
    expect(pick?.["oneOf"]).toBeUndefined();
  });

  test("keeps supported string formats and drops unsupported ones", () => {
    const { schema } = sanitizeForAnthropic({
      type: "object",
      properties: { when: { type: "string", format: "date-time" }, odd: { type: "string", format: "byte" } },
    });
    const properties = schema["properties"] as Record<string, Record<string, unknown>>;
    expect(properties["when"]?.["format"]).toBe("date-time");
    expect(properties["odd"]?.["format"]).toBeUndefined();
  });

  test("replaces a non-false additionalProperties", () => {
    const { schema, stripped } = sanitizeForAnthropic({
      type: "object", properties: { a: { type: "string" } }, additionalProperties: true,
    });
    expect(schema["additionalProperties"]).toBe(false);
    expect(stripped["additionalProperties(non-false)"]).toBe(1);
  });

  test("preserves enum, const and $defs/$ref", () => {
    const { schema } = sanitizeForAnthropic({
      type: "object",
      $defs: { Colour: { type: "string", enum: ["red", "green"] } },
      properties: { kind: { const: "move" }, colour: { $ref: "#/$defs/Colour" } },
    });
    const properties = schema["properties"] as Record<string, Record<string, unknown>>;
    expect(properties["kind"]?.["const"]).toBe("move");
    expect(properties["colour"]?.["$ref"]).toBe("#/$defs/Colour");
    const defs = schema["$defs"] as Record<string, Record<string, unknown>>;
    expect(defs["Colour"]?.["enum"]).toEqual(["red", "green"]);
  });

  test("rejects a recursive schema instead of looping forever", () => {
    // Anthropic cannot express recursion, and a naive walk would not terminate.
    const recursive = {
      type: "object",
      $defs: { Node: { type: "object", properties: { child: { $ref: "#/$defs/Node" } } } },
      properties: { root: { $ref: "#/$defs/Node" } },
    };
    expect(() => sanitizeForAnthropic(recursive)).toThrow(UnrepresentableSchemaError);
  });

  test("rejects a non-object schema", () => {
    expect(() => sanitizeForAnthropic("nope")).toThrow(UnrepresentableSchemaError);
  });
});
