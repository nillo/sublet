/**
 * JSON Schema sanitizer for Anthropic structured outputs (`output_config.format`).
 *
 * Anthropic's structured-output engine accepts a deliberately narrow JSON Schema
 * dialect. Anything outside it is a 400 at request time, so we normalise here
 * rather than discovering it upstream.
 *
 * The transform is an ALLOWLIST, not a blocklist: an unrecognised keyword is
 * dropped. Client schemas come from arbitrary generators (Zod, Pydantic,
 * zod-to-json-schema, hand-written) and a blocklist would silently pass through
 * the next keyword some generator starts emitting.
 *
 * Verified against the real consumer schema
 * (`test/fixtures/openra-schemas.json`, produced by Zod 4.4.3 `z.toJSONSchema`),
 * which carries: $schema, default x46, maximum x150, minimum x89,
 * exclusiveMinimum x61, pattern x47, maxLength x44, minLength x41,
 * maxItems x30, minItems x27 — every one of them unsupported.
 */

/** Keywords Anthropic's structured-output dialect understands. */
const ALLOWED_KEYWORDS = new Set([
  // structural
  "type",
  "properties",
  "required",
  "items",
  "prefixItems",
  "additionalProperties",
  // composition
  "anyOf",
  "allOf",
  "enum",
  "const",
  // references
  "$ref",
  "$defs",
  "definitions",
  // annotations (harmless, and description materially improves output quality)
  "description",
  "title",
  // string formats — only the supported set, filtered separately below
  "format",
]);

/** String `format` values Anthropic accepts. Anything else is dropped. */
const ALLOWED_FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);

const JSON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "integer",
  "number",
  "boolean",
  "null",
]);

export interface SanitizeResult {
  schema: Record<string, unknown>;
  /** Keyword names that were dropped, with a count each. For diagnostics/logging. */
  stripped: Record<string, number>;
}

export class UnrepresentableSchemaError extends Error {
  constructor(message: string, readonly pointer: string) {
    super(message);
    this.name = "UnrepresentableSchemaError";
  }
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalise a client-supplied JSON Schema into Anthropic's supported dialect.
 *
 * Throws {@link UnrepresentableSchemaError} when the schema cannot be expressed
 * at all (a `$ref` cycle). Callers turn that into a local 400 rather than
 * spending an upstream round trip to learn the same thing — and, for the OpenRA
 * consumer specifically, a 400 is what triggers its `json_object` repair path.
 */
export function sanitizeForAnthropic(input: unknown): SanitizeResult {
  if (!isPlainObject(input)) {
    throw new UnrepresentableSchemaError("schema must be a JSON object", "#");
  }

  const stripped: Record<string, number> = {};
  const note = (keyword: string): void => {
    stripped[keyword] = (stripped[keyword] ?? 0) + 1;
  };

  // `$ref` cycle detection. Anthropic rejects recursive schemas outright, and a
  // naive recursive walk over one would not terminate.
  const refTargets = collectRefTargets(input);
  if (refTargets.cyclic) {
    throw new UnrepresentableSchemaError(
      "recursive schemas are not supported by Anthropic structured outputs",
      refTargets.pointer,
    );
  }

  const walk = (node: unknown, pointer: string, depth: number): unknown => {
    if (depth > 64) {
      throw new UnrepresentableSchemaError("schema nesting exceeds 64 levels", pointer);
    }
    if (Array.isArray(node)) {
      return node.map((entry, index) => walk(entry, `${pointer}/${index}`, depth + 1));
    }
    if (!isPlainObject(node)) return node;

    const out: JsonObject = {};

    for (const [key, value] of Object.entries(node)) {
      // `oneOf` is semantically "exactly one"; Anthropic only speaks `anyOf`.
      // For a constrained-decoding grammar the distinction is not observable,
      // so this is a rename rather than a loss.
      if (key === "oneOf") {
        out["anyOf"] = walk(value, `${pointer}/oneOf`, depth + 1);
        continue;
      }

      if (!ALLOWED_KEYWORDS.has(key)) {
        note(key);
        continue;
      }

      if (key === "format") {
        if (typeof value === "string" && ALLOWED_FORMATS.has(value)) out[key] = value;
        else note("format");
        continue;
      }

      // `properties` / `$defs` are maps of name -> schema. Their KEYS are
      // user data, not keywords, so recurse into the values without filtering
      // the keys themselves.
      if (key === "properties" || key === "$defs" || key === "definitions") {
        if (isPlainObject(value)) {
          const mapped: JsonObject = {};
          for (const [name, sub] of Object.entries(value)) {
            mapped[name] = walk(sub, `${pointer}/${key}/${name}`, depth + 1);
          }
          out[key] = mapped;
        }
        continue;
      }

      if (key === "additionalProperties") {
        // Only `false` is accepted. A schema-valued or `true` value is dropped
        // and replaced by the mandatory `false` below.
        if (value !== false) note("additionalProperties(non-false)");
        continue;
      }

      if (key === "type") {
        const kept = normaliseType(value);
        if (kept === undefined) note("type(unsupported)");
        else out[key] = kept;
        continue;
      }

      out[key] = walk(value, `${pointer}/${key}`, depth + 1);
    }

    // Anthropic requires every object node to pin `additionalProperties: false`
    // and to list every property in `required`. Generators are inconsistent
    // about both, so we assert them here instead of trusting the input.
    const isObjectNode =
      out["type"] === "object" ||
      (Array.isArray(out["type"]) && (out["type"] as unknown[]).includes("object")) ||
      (out["properties"] !== undefined && out["type"] === undefined);

    if (isObjectNode) {
      out["additionalProperties"] = false;
      const properties = out["properties"];
      if (isPlainObject(properties)) {
        const names = Object.keys(properties);
        const existing = Array.isArray(out["required"])
          ? (out["required"] as unknown[]).filter((n): n is string => typeof n === "string")
          : [];
        // Union, preserving declared order first so diffs stay readable.
        const required = [...existing.filter((n) => names.includes(n))];
        for (const name of names) if (!required.includes(name)) required.push(name);
        if (required.length > 0) out["required"] = required;
        else delete out["required"];
      }
    }

    return out;
  };

  const schema = walk(input, "#", 0) as JsonObject;
  return { schema, stripped };
}

function normaliseType(value: unknown): unknown {
  if (typeof value === "string") return JSON_SCHEMA_TYPES.has(value) ? value : undefined;
  if (Array.isArray(value)) {
    const kept = value.filter((v): v is string => typeof v === "string" && JSON_SCHEMA_TYPES.has(v));
    if (kept.length === 0) return undefined;
    return kept.length === 1 ? kept[0] : kept;
  }
  return undefined;
}

/**
 * Walk `$ref` pointers to detect cycles before the main transform runs.
 * Only handles local `#/...` pointers; a remote `$ref` is unresolvable anyway
 * and is treated as unrepresentable by the caller when it fails upstream.
 */
function collectRefTargets(root: JsonObject): { cyclic: boolean; pointer: string } {
  const edges = new Map<string, string[]>();

  const resolve = (pointer: string): unknown => {
    if (!pointer.startsWith("#")) return undefined;
    const parts = pointer.slice(1).split("/").filter(Boolean).map(decodePointerSegment);
    let node: unknown = root;
    for (const part of parts) {
      if (Array.isArray(node)) node = node[Number(part)];
      else if (isPlainObject(node)) node = node[part];
      else return undefined;
    }
    return node;
  };

  const scan = (node: unknown, owner: string): void => {
    if (Array.isArray(node)) {
      for (const entry of node) scan(entry, owner);
      return;
    }
    if (!isPlainObject(node)) return;
    const ref = node["$ref"];
    if (typeof ref === "string") {
      const list = edges.get(owner) ?? [];
      list.push(ref);
      edges.set(owner, list);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref") continue;
      scan(value, owner);
    }
  };

  // Build the graph rooted at each $defs entry plus the document root.
  scan(root, "#");
  const defs = root["$defs"] ?? root["definitions"];
  if (isPlainObject(defs)) {
    for (const [name, sub] of Object.entries(defs)) {
      const key = root["$defs"] ? `#/$defs/${name}` : `#/definitions/${name}`;
      scan(sub, key);
    }
  }

  const state = new Map<string, 0 | 1 | 2>();
  let cyclePointer = "#";

  const visit = (node: string): boolean => {
    const current = state.get(node) ?? 0;
    if (current === 1) {
      cyclePointer = node;
      return true;
    }
    if (current === 2) return false;
    state.set(node, 1);
    for (const target of edges.get(node) ?? []) {
      if (resolve(target) === undefined) continue;
      if (visit(target)) return true;
    }
    state.set(node, 2);
    return false;
  };

  for (const node of new Set<string>(["#", ...edges.keys()])) {
    if (visit(node)) return { cyclic: true, pointer: cyclePointer };
  }
  return { cyclic: false, pointer: "#" };
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}
