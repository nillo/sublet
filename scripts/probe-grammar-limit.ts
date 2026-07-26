/**
 * Phase 0 follow-up: locate Anthropic's structured-output grammar-size ceiling.
 *
 * P5 of the main probe failed with:
 *   "The compiled grammar is too large, which would cause performance issues."
 *
 * That is an undocumented limit and it decides the whole structured-output
 * strategy, so measure it rather than guess. We need to know:
 *   1. Which of the consumer's three schemas fit at all
 *   2. Whether `description` stripping buys headroom (i.e. is prose in the grammar?)
 *   3. Roughly where the ceiling sits, so the proxy can pre-flight a schema
 *      locally instead of burning a round trip to discover it
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeForAnthropic } from "../src/backends/anthropic/schema.ts";

const FIXTURE_DIR = join(import.meta.dir, "..", "test", "fixtures");
const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

function loadToken(): string {
  const explicit = process.env["SUBLET_CLAUDE_TOKEN"];
  if (explicit) return explicit;
  try {
    const raw = readFileSync(join(homedir(), ".claude", ".headless-setup-token"), "utf8").trim();
    if (raw.startsWith("sk-ant-oat")) return raw;
  } catch { /* fall through */ }
  const parsed = JSON.parse(
    readFileSync(join(homedir(), ".claude", ".credentials.json"), "utf8"),
  ) as { claudeAiOauth?: { accessToken?: string } };
  const token = parsed.claudeAiOauth?.accessToken;
  if (!token) throw new Error("no Claude OAuth token found");
  return token;
}

const TOKEN = loadToken();

async function trySchema(schema: unknown): Promise<{ status: number; error: string }> {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20,claude-code-20250219",
    },
    body: JSON.stringify({
      model: "claude-opus-5",
      max_tokens: 16,
      thinking: { type: "disabled" },
      system: [{ type: "text", text: CLAUDE_CODE_SYSTEM }],
      messages: [{ role: "user", content: "ok" }],
      output_config: { effort: "low", format: { type: "json_schema", schema } },
    }),
  });
  const text = await response.text();
  if (response.status === 200) return { status: 200, error: "" };
  let message = text.slice(0, 200);
  try {
    const j = JSON.parse(text) as { error?: { message?: string } };
    message = j.error?.message ?? message;
  } catch { /* keep raw */ }
  return { status: response.status, error: message };
}

/** Recursively drop `description` / `title` so we can price prose separately. */
function stripProse(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripProse);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "description" || k === "title") continue;
    out[k] = k === "properties" || k === "$defs"
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, s]) => [n, stripProse(s)]))
      : stripProse(v);
  }
  return out;
}

/** Keep only the first `n` members of every `anyOf` union. */
function truncateUnions(node: unknown, n: number): unknown {
  if (Array.isArray(node)) return node.map((e) => truncateUnions(e, n));
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "anyOf" && Array.isArray(v)) {
      out[k] = v.slice(0, n).map((e) => truncateUnions(e, n));
    } else if (k === "properties" || k === "$defs") {
      out[k] = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([name, s]) => [name, truncateUnions(s, n)]),
      );
    } else {
      out[k] = truncateUnions(v, n);
    }
  }
  return out;
}

const bytes = (v: unknown) => JSON.stringify(v).length;
const fixtures = JSON.parse(readFileSync(join(FIXTURE_DIR, "openra-schemas.json"), "utf8")) as
  Record<string, unknown>;

const findings: Array<Record<string, unknown>> = [];

console.log("Anthropic structured-output grammar ceiling\n");

// --- 1. the three production schemas, as-is -------------------------------
console.log("1. Consumer schemas, post-sanitizer");
for (const name of ["PlanningBatchSchema", "ArsenalActionBatchSchema", "AgentActionBatchSchema"]) {
  const { schema } = sanitizeForAnthropic(fixtures[name]);
  const size = bytes(schema);
  const { status, error } = await trySchema(schema);
  const verdict = status === 200 ? "ACCEPTED" : "REJECTED";
  console.log(`   ${verdict.padEnd(9)} ${name.padEnd(26)} ${String(size).padStart(6)}B  ${error.slice(0, 70)}`);
  findings.push({ probe: "as-is", name, bytes: size, status, error });
}

// --- 2. does dropping descriptions help? ----------------------------------
console.log("\n2. Same schemas with description/title stripped");
for (const name of ["ArsenalActionBatchSchema", "AgentActionBatchSchema"]) {
  const { schema } = sanitizeForAnthropic(fixtures[name]);
  const lean = stripProse(schema);
  const size = bytes(lean);
  const { status, error } = await trySchema(lean);
  const verdict = status === 200 ? "ACCEPTED" : "REJECTED";
  console.log(`   ${verdict.padEnd(9)} ${name.padEnd(26)} ${String(size).padStart(6)}B (was ${bytes(schema)}B)  ${error.slice(0, 60)}`);
  findings.push({ probe: "no-prose", name, bytes: size, status, error });
}

// --- 3. bisect on union width to find the ceiling -------------------------
console.log("\n3. Bisecting AgentActionBatchSchema by anyOf width");
{
  const { schema } = sanitizeForAnthropic(fixtures["AgentActionBatchSchema"]);
  const widths = [1, 2, 3, 4, 6, 8, 12];
  let lastAccepted = 0;
  let lastAcceptedBytes = 0;
  for (const n of widths) {
    const cut = truncateUnions(schema, n);
    const size = bytes(cut);
    const { status, error } = await trySchema(cut);
    const verdict = status === 200 ? "ACCEPTED" : "REJECTED";
    console.log(`   ${verdict.padEnd(9)} anyOf<=${String(n).padStart(2)}  ${String(size).padStart(6)}B  ${error.slice(0, 55)}`);
    findings.push({ probe: "bisect", unionWidth: n, bytes: size, status, error });
    if (status === 200) { lastAccepted = n; lastAcceptedBytes = size; } else break;
  }
  console.log(`\n   → widest accepted union: ${lastAccepted} members (${lastAcceptedBytes}B)`);
}

writeFileSync(
  join(FIXTURE_DIR, "probe-grammar-limit.json"),
  JSON.stringify({ probedAt: new Date().toISOString(), findings }, null, 2),
);
console.log(`\nfixtures written: test/fixtures/probe-grammar-limit.json`);
