/**
 * Phase 0 capability probe — the gate for the whole build.
 *
 * Answers the assumptions the Anthropic backend design rests on, against the
 * REAL OAuth path (not an API key), and records every response as a fixture.
 *
 *   P0  Is the "You are Claude Code" system block actually required?
 *   P1  Baseline: does the OAuth token work at all?
 *   P2  Does `output_config.format` json_schema work over OAuth?
 *   P3  Does `temperature` 400 on claude-opus-5?
 *   P4  Do thinking:disabled + effort:low + output_config combine legally?
 *   P5  Is the real OpenRA AgentActionBatchSchema accepted post-sanitizer?
 *   P6  Does prompt caching engage (cache_read_input_tokens > 0 on call 2)?
 *
 * Run:  bun run scripts/probe-anthropic.ts
 *
 * Costs a handful of small Haiku/Opus calls against the Max subscription.
 * The access token is never logged, never written to a fixture, and never
 * leaves this process.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeForAnthropic } from "../src/backends/anthropic/schema.ts";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_BETA = "oauth-2025-04-20,claude-code-20250219,fine-grained-tool-streaming-2025-05-14";
const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

const FIXTURE_DIR = join(import.meta.dir, "..", "test", "fixtures");
const OUT_FILE = join(FIXTURE_DIR, "probe-anthropic.json");

// ---------------------------------------------------------------- credentials

function loadToken(): { token: string; source: string; expiresAt: number | null } {
  const explicit = process.env["SUBLET_CLAUDE_TOKEN"];
  if (explicit) return { token: explicit, source: "env:SUBLET_CLAUDE_TOKEN", expiresAt: null };

  const setupToken = join(homedir(), ".claude", ".headless-setup-token");
  try {
    const raw = readFileSync(setupToken, "utf8").trim();
    if (raw.startsWith("sk-ant-oat")) return { token: raw, source: setupToken, expiresAt: null };
  } catch { /* fall through */ }

  const credentials = join(homedir(), ".claude", ".credentials.json");
  const parsed = JSON.parse(readFileSync(credentials, "utf8")) as {
    claudeAiOauth?: { accessToken?: string; expiresAt?: number };
  };
  const token = parsed.claudeAiOauth?.accessToken;
  if (!token) throw new Error(`no claudeAiOauth.accessToken in ${credentials}`);
  return { token, source: credentials, expiresAt: parsed.claudeAiOauth?.expiresAt ?? null };
}

// ------------------------------------------------------------------- plumbing

interface ProbeOutcome {
  name: string;
  question: string;
  expectation: string;
  status: number;
  ok: boolean;
  verdict: "PASS" | "FAIL" | "INFO";
  note: string;
  body: unknown;
  requestSummary: Record<string, unknown>;
}

const results: ProbeOutcome[] = [];

async function call(
  body: Record<string, unknown>,
): Promise<{ status: number; json: unknown; headers: Record<string, string> }> {
  const response = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": ANTHROPIC_BETA,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { __raw: text.slice(0, 2000) };
  }
  const headers: Record<string, string> = {};
  for (const key of ["retry-after", "request-id", "anthropic-ratelimit-unified-status"]) {
    const value = response.headers.get(key);
    if (value) headers[key] = value;
  }
  return { status: response.status, json, headers };
}

/** Summarise a request for the fixture WITHOUT the token or bulky schema bodies. */
function summarise(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { model: body["model"], max_tokens: body["max_tokens"] };
  if (body["temperature"] !== undefined) out["temperature"] = body["temperature"];
  if (body["thinking"] !== undefined) out["thinking"] = body["thinking"];
  if (body["output_config"] !== undefined) {
    const oc = body["output_config"] as Record<string, unknown>;
    const format = oc["format"] as Record<string, unknown> | undefined;
    out["output_config"] = {
      ...(oc["effort"] !== undefined ? { effort: oc["effort"] } : {}),
      ...(format ? { format: { type: format["type"], schemaBytes: JSON.stringify(format["schema"]).length } } : {}),
    };
  }
  out["systemBlocks"] = Array.isArray(body["system"]) ? (body["system"] as unknown[]).length : 0;
  return out;
}

function record(o: ProbeOutcome): void {
  results.push(o);
  const mark = o.verdict === "PASS" ? "[32mPASS[0m"
    : o.verdict === "FAIL" ? "[31mFAIL[0m"
      : "[36mINFO[0m";
  console.log(`  ${mark}  ${o.name} — HTTP ${o.status} — ${o.note}`);
}

function errText(json: unknown): string {
  const e = (json as { error?: { message?: string; type?: string } } | null)?.error;
  if (!e) return "";
  return `${e.type ?? "?"}: ${(e.message ?? "").slice(0, 220)}`;
}

function textOf(json: unknown): string {
  const content = (json as { content?: Array<{ type: string; text?: string }> } | null)?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
}

function usageOf(json: unknown): Record<string, number> {
  const u = (json as { usage?: Record<string, unknown> } | null)?.usage ?? {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(u)) if (typeof v === "number") out[k] = v;
  return out;
}

const claudeCodeSystem = (extra?: string) => [
  { type: "text", text: CLAUDE_CODE_SYSTEM },
  ...(extra ? [{ type: "text", text: extra }] : []),
];

// ----------------------------------------------------------------------- main

const { token: TOKEN, source: TOKEN_SOURCE, expiresAt } = loadToken();

console.log("sublet — Phase 0 capability probe");
console.log(`  credential: ${TOKEN_SOURCE.replace(homedir(), "~")}  (sk-ant-oat…, ${TOKEN.length} chars)`);
if (expiresAt) {
  const minutes = Math.round((expiresAt - Date.now()) / 60000);
  console.log(`  expires in: ${minutes} min${minutes < 5 ? "  ⚠️  refresh first" : ""}`);
}
console.log("");

// ---- P0: is the Claude Code system block actually required? ----------------
console.log("P0  Is the 'You are Claude Code' system block required?");
{
  const body = {
    model: "claude-opus-5",
    max_tokens: 32,
    system: [{ type: "text", text: "You are a helpful assistant." }],
    messages: [{ role: "user", content: "Reply with exactly: OK" }],
  };
  const { status, json } = await call(body);
  record({
    name: "P0 wrong system block",
    question: "Does a non-Claude-Code system block fail on opus-5?",
    expectation: "400 (documents the requirement)",
    status, ok: status === 200,
    verdict: status === 400 ? "PASS" : "INFO",
    note: status === 400
      ? `rejected as expected — ${errText(json)}`
      : `accepted (HTTP ${status}) — requirement may be looser than documented`,
    body: json, requestSummary: summarise(body),
  });
}

// ---- P1: baseline ---------------------------------------------------------
console.log("\nP1  Baseline: does the OAuth token work?");
{
  const body = {
    model: "claude-opus-5",
    max_tokens: 32,
    system: claudeCodeSystem(),
    messages: [{ role: "user", content: "Reply with exactly: OK" }],
  };
  const { status, json } = await call(body);
  record({
    name: "P1 baseline",
    question: "Does Bearer <oat> + the Claude Code system block work?",
    expectation: "200",
    status, ok: status === 200,
    verdict: status === 200 ? "PASS" : "FAIL",
    note: status === 200 ? `text=${JSON.stringify(textOf(json).slice(0, 40))}` : errText(json),
    body: json, requestSummary: summarise(body),
  });
}

// ---- P2: output_config.format over OAuth ----------------------------------
console.log("\nP2  Does output_config.format json_schema work over OAuth?  ← THE GATE");
{
  const body = {
    model: "claude-opus-5",
    max_tokens: 256,
    system: claudeCodeSystem(),
    messages: [{ role: "user", content: "Emit a unit named Rifle Infantry costing 100." }],
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { name: { type: "string" }, cost: { type: "integer" } },
          required: ["name", "cost"],
          additionalProperties: false,
        },
      },
    },
  };
  const { status, json } = await call(body);
  let parsed = false;
  try { JSON.parse(textOf(json)); parsed = true; } catch { /* not JSON */ }
  record({
    name: "P2 output_config.format",
    question: "Native structured outputs over the OAuth path?",
    expectation: "200 with a parseable JSON body",
    status, ok: status === 200 && parsed,
    verdict: status === 200 && parsed ? "PASS" : "FAIL",
    note: status === 200
      ? `parsed=${parsed} text=${JSON.stringify(textOf(json).slice(0, 80))}`
      : errText(json),
    body: json, requestSummary: summarise(body),
  });
}

// ---- P3: temperature ------------------------------------------------------
console.log("\nP3  Does temperature 400 on claude-opus-5?");
{
  const body = {
    model: "claude-opus-5",
    max_tokens: 32,
    temperature: 0.2,
    system: claudeCodeSystem(),
    messages: [{ role: "user", content: "Reply with exactly: OK" }],
  };
  const { status, json } = await call(body);
  record({
    name: "P3 temperature on opus-5",
    question: "Is `temperature` rejected? (OpenRA sends 0.2 unconditionally)",
    expectation: "400 — proxy must strip it",
    status, ok: status === 200,
    verdict: status === 400 ? "PASS" : "INFO",
    note: status === 400
      ? `rejected as predicted — ${errText(json)}`
      : `ACCEPTED (HTTP ${status}) — stripping is then belt-and-braces, not required`,
    body: json, requestSummary: summarise(body),
  });
}

// ---- P4: thinking disabled + effort + format ------------------------------
console.log("\nP4  Do thinking:disabled + effort:low + output_config combine?");
{
  const body = {
    model: "claude-opus-5",
    max_tokens: 256,
    thinking: { type: "disabled" },
    system: claudeCodeSystem(),
    messages: [{ role: "user", content: "Emit a unit named Rifle Infantry costing 100." }],
    output_config: {
      effort: "low",
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { name: { type: "string" }, cost: { type: "integer" } },
          required: ["name", "cost"],
          additionalProperties: false,
        },
      },
    },
  };
  const { status, json } = await call(body);
  record({
    name: "P4 thinking-off + effort + format",
    question: "Legal combination? (needed so max_tokens means response length)",
    expectation: "200",
    status, ok: status === 200,
    verdict: status === 200 ? "PASS" : "FAIL",
    note: status === 200
      ? `stop_reason=${(json as { stop_reason?: string }).stop_reason} usage=${JSON.stringify(usageOf(json))}`
      : errText(json),
    body: json, requestSummary: summarise(body),
  });
}

// ---- P5: the real OpenRA schema, post-sanitizer ----------------------------
console.log("\nP5  Is the real OpenRA AgentActionBatchSchema accepted post-sanitizer?");
{
  const fixtures = JSON.parse(readFileSync(join(FIXTURE_DIR, "openra-schemas.json"), "utf8")) as
    Record<string, unknown>;
  const raw = fixtures["AgentActionBatchSchema"];
  const { schema, stripped } = sanitizeForAnthropic(raw);
  console.log(`     sanitizer stripped: ${JSON.stringify(stripped)}`);
  console.log(`     schema: ${JSON.stringify(raw).length} → ${JSON.stringify(schema).length} bytes`);

  const body = {
    model: "claude-opus-5",
    max_tokens: 2048,
    thinking: { type: "disabled" },
    system: claudeCodeSystem(
      "You are commanding in an OpenRA skirmish. Respond with one action batch.",
    ),
    messages: [{
      role: "user",
      content: "decisionId=probe-1 observedSequence=1 observedWorldTick=100. You have one rifle infantry at cell (10,10). Move it to (12,12).",
    }],
    output_config: { effort: "low", format: { type: "json_schema", schema } },
  };
  const { status, json } = await call(body);
  let parsed: unknown = null;
  let parseOk = false;
  try { parsed = JSON.parse(textOf(json)); parseOk = true; } catch { /* not JSON */ }
  record({
    name: "P5 real OpenRA schema",
    question: "Does the production consumer schema survive the sanitizer?",
    expectation: "200 with a schema-shaped JSON body",
    status, ok: status === 200 && parseOk,
    verdict: status === 200 && parseOk ? "PASS" : "FAIL",
    note: status === 200
      ? `parsed=${parseOk} stop_reason=${(json as { stop_reason?: string }).stop_reason} keys=${parseOk && parsed ? Object.keys(parsed as object).join(",") : "-"}`
      : errText(json),
    body: json,
    requestSummary: { ...summarise(body), sanitizerStripped: stripped },
  });
}

// ---- P6: prompt caching ---------------------------------------------------
console.log("\nP6  Does prompt caching engage on the second identical call?");
{
  // Needs to clear the 512-token minimum for opus-5, so pad the cached block.
  const bulk = "Rules reference. ".repeat(400);
  const system = [
    { type: "text", text: CLAUDE_CODE_SYSTEM },
    { type: "text", text: bulk, cache_control: { type: "ephemeral" } },
  ];
  const mk = (q: string) => ({
    model: "claude-opus-5",
    max_tokens: 32,
    thinking: { type: "disabled" },
    system,
    messages: [{ role: "user", content: q }],
    output_config: { effort: "low" },
  });

  const first = await call(mk("Reply with exactly: ONE"));
  const second = await call(mk("Reply with exactly: TWO"));
  const u1 = usageOf(first.json);
  const u2 = usageOf(second.json);
  const cacheRead = u2["cache_read_input_tokens"] ?? 0;
  record({
    name: "P6 prompt caching",
    question: "cache_read_input_tokens > 0 on the second call?",
    expectation: "> 0 (this is the quota strategy for the benchmark)",
    status: second.status,
    ok: second.status === 200,
    verdict: cacheRead > 0 ? "PASS" : first.status === 200 && second.status === 200 ? "FAIL" : "INFO",
    note: second.status === 200
      ? `call1 write=${u1["cache_creation_input_tokens"] ?? 0} → call2 read=${cacheRead}`
      : errText(second.json),
    body: { first: first.json, second: second.json },
    requestSummary: summarise(mk("...")),
  });
}

// ------------------------------------------------------------------- report

mkdirSync(FIXTURE_DIR, { recursive: true });
writeFileSync(
  OUT_FILE,
  JSON.stringify(
    { probedAt: new Date().toISOString(), model: "claude-opus-5", results },
    null,
    2,
  ),
);

const failures = results.filter((r) => r.verdict === "FAIL");
console.log(`\n${"─".repeat(62)}`);
console.log(`fixtures written: ${OUT_FILE.replace(homedir(), "~")}`);

const gate = results.find((r) => r.name === "P2 output_config.format");
if (gate?.verdict === "PASS") {
  console.log("[32mGATE OPEN[0m  — native structured outputs work over OAuth.");
} else {
  console.log("[31mGATE CLOSED[0m — output_config rejected; fall back to forced tool_use.");
}
if (failures.length > 0) {
  console.log(`[31m${failures.length} probe(s) failed:[0m ${failures.map((f) => f.name).join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("[32mall probes passed[0m");
}
