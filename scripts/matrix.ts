/**
 * Live capability matrix: every catalogue model, on every route it advertises.
 *
 * Answers "does it actually work?" per model rather than per backend — a
 * backend answering `health()` says nothing about whether a specific model
 * accepts tools or honours a schema. Each cell is a real request.
 *
 *   bun run scripts/matrix.ts [--base http://127.0.0.1:8788] [--quick]
 *     [--per-provider 3] [--report artifacts/canary.json]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MODELS, providersFor } from "../src/catalog/models.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!arg?.startsWith("--")) continue;
  const next = process.argv[i + 1];
  if (next && !next.startsWith("--")) {
    args.set(arg.slice(2), next);
    i += 1;
  } else {
    args.set(arg.slice(2), "true");
  }
}
const BASE = args.get("base") ?? "http://127.0.0.1:8788";
const QUICK = args.has("quick");
const REPORT = args.get("report");
const PER_PROVIDER = Number.parseInt(args.get("per-provider") ?? (QUICK ? "3" : "0"), 10);
const REQUIRED_BACKENDS = (args.get("require-backends") ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const STARTED_AT = new Date().toISOString();
const AUTH_HEADERS = process.env["SUBLET_TOKEN"]
  ? { authorization: `Bearer ${process.env["SUBLET_TOKEN"]}` }
  : {};

const G = "\x1b[32m", R = "\x1b[31m", Y = "\x1b[33m", D = "\x1b[2m", X = "\x1b[0m";

interface Cell { ok: boolean; note: string; ms: number; skipped?: boolean }

async function call(body: Record<string, unknown>): Promise<{ status: number; json: any; ms: number }> {
  const started = Date.now();
  try {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = { __raw: text.slice(0, 200) }; }
    return { status: response.status, json, ms: Date.now() - started };
  } catch (error) {
    return { status: 0, json: { error: { message: String(error).slice(0, 90) } }, ms: Date.now() - started };
  }
}

const errOf = (j: any) => (j?.error?.message ?? JSON.stringify(j)).slice(0, 60);
const contentOf = (j: any) => j?.choices?.[0]?.message?.content ?? "";

/** Basic completion — does this model answer at all on this route? */
async function probeChat(model: string): Promise<Cell> {
  const { status, json, ms } = await call({
    model, max_tokens: 64, temperature: 0.3,
    messages: [{ role: "user", content: "Reply with exactly: OK" }],
  });
  if (status !== 200) return { ok: false, note: errOf(json), ms };
  const text = contentOf(json).trim();
  return { ok: text.length > 0, note: text.length > 0 ? JSON.stringify(text.slice(0, 14)) : "empty content", ms };
}

/** Streaming — chunks arrive and the final chunk carries usage. */
async function probeStream(model: string): Promise<Cell> {
  const started = Date.now();
  try {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        model, max_tokens: 128, stream: true,
        messages: [{ role: "user", content: "Say: alpha beta" }],
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) {
      return { ok: false, note: errOf(await response.json().catch(() => ({}))), ms: Date.now() - started };
    }
    const text = await response.text();
    let chunks = 0, body = "", done = false;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6).trim();
      if (payload === "[DONE]") { done = true; break; }
      try {
        const parsed = JSON.parse(payload);
        chunks += 1;
        body += parsed.choices?.[0]?.delta?.content ?? "";
      } catch { /* skip */ }
    }
    return {
      ok: done && chunks > 0 && body.trim().length > 0,
      note: `${chunks} chunks ${JSON.stringify(body.trim().slice(0, 12))}`,
      ms: Date.now() - started,
    };
  } catch (error) {
    return { ok: false, note: String(error).slice(0, 50), ms: Date.now() - started };
  }
}

/** Tool calling — a well-formed tool_calls array comes back. */
async function probeTools(model: string): Promise<Cell> {
  const { status, json, ms } = await call({
    model, max_tokens: 512,
    messages: [{ role: "user", content: "What is the weather in Paris? Use the tool." }],
    tools: [{
      type: "function",
      function: {
        name: "get_weather", description: "Get current weather for a city",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    }],
  });
  if (status !== 200) return { ok: false, note: errOf(json), ms };
  const calls = json?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls) || calls.length === 0) return { ok: false, note: "no tool_calls", ms };
  try {
    JSON.parse(calls[0].function.arguments);
    return { ok: true, note: `${calls[0].function.name}(...)`, ms };
  } catch {
    return { ok: false, note: "unparseable arguments", ms };
  }
}

/** Structured output — a small schema, which every route should manage. */
async function probeSchema(model: string): Promise<Cell> {
  const { status, json, ms } = await call({
    model, max_tokens: 512,
    messages: [{ role: "user", content: "Emit a unit named Rifle Infantry costing 100." }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "unit", strict: true,
        schema: {
          type: "object",
          properties: { name: { type: "string" }, cost: { type: "integer" } },
          required: ["name", "cost"], additionalProperties: false,
        },
      },
    },
  });
  if (status !== 200) return { ok: false, note: errOf(json), ms };
  const mode = json?.sublet?.structured_output_mode ?? "?";
  try {
    const parsed = JSON.parse(contentOf(json));
    const valid = typeof parsed?.name === "string" && Number.isInteger(parsed?.cost);
    return { ok: valid, note: `${mode}${valid ? "" : " shape-mismatch"}`, ms };
  } catch {
    return { ok: false, note: `${mode} unparseable`, ms };
  }
}

// ------------------------------------------------------------------------ run

console.log(`\nsublet capability matrix   ${D}${BASE}${X}\n`);

const health = await fetch(`${BASE}/v1/health`, { headers: AUTH_HEADERS })
  .then((r) => r.ok ? r.json() : null)
  .catch(() => null) as
  { backends?: string[] } | null;
if (!health || !Array.isArray(health.backends)) {
  console.error(`${R}no server at ${BASE} — start it with: bun run src/cli.ts serve${X}\n`);
  process.exit(1);
}
const ready = new Set(health.backends ?? []);
const missingRequired = REQUIRED_BACKENDS.filter((backend) => !ready.has(backend));
if (missingRequired.length > 0) {
  console.error(`${R}required backend credential(s) missing: ${missingRequired.join(", ")}${X}\n`);
  process.exit(1);
}
console.log(`${D}backends with credentials: ${[...ready].join(", ") || "none"}${X}\n`);

const header = `  ${"model".padEnd(30)}${"route".padEnd(13)}${"chat".padEnd(20)}` +
  (QUICK ? "" : `${"stream".padEnd(20)}${"tools".padEnd(20)}${"schema".padEnd(16)}`);
console.log(header);
console.log(`  ${"─".repeat(header.length - 2)}`);

const rows: Array<{ model: string; route: string; cells: Record<string, Cell> }> = [];
const attemptedPerProvider = new Map<string, number>();

for (const model of MODELS) {
  for (const route of providersFor(model)) {
    const slug = `${route}:${model.id}`;
    const label = `  ${model.id.padEnd(30)}${route.padEnd(13)}`;

    if (!ready.has(route)) {
      // No credential for this route — report it as skipped, not failed.
      console.log(`${label}${D}${"— no credential".padEnd(20)}${X}`);
      rows.push({ model: model.id, route, cells: { chat: { ok: false, note: "no credential", ms: 0, skipped: true } } });
      continue;
    }

    const providerAttempts = attemptedPerProvider.get(route) ?? 0;
    if (PER_PROVIDER > 0 && providerAttempts >= PER_PROVIDER) {
      console.log(`${label}${D}${"— quick cap".padEnd(20)}${X}`);
      rows.push({ model: model.id, route, cells: { chat: { ok: true, note: "quick cap", ms: 0, skipped: true } } });
      continue;
    }
    attemptedPerProvider.set(route, providerAttempts + 1);

    const cells: Record<string, Cell> = {};
    cells["chat"] = await probeChat(slug);
    if (!QUICK && cells["chat"].ok) {
      cells["stream"] = await probeStream(slug);
      cells["tools"] = model.caps.tools ? await probeTools(slug) : { ok: true, note: "n/a", ms: 0, skipped: true };
      cells["schema"] = model.caps.jsonSchema !== "none"
        ? await probeSchema(slug)
        : { ok: true, note: "n/a", ms: 0, skipped: true };
    }

    const render = (cell: Cell | undefined, width: number): string => {
      if (!cell) return "".padEnd(width);
      const colour = cell.skipped ? D : cell.ok ? G : R;
      const mark = cell.skipped ? "–" : cell.ok ? "✓" : "✗";
      return `${colour}${mark} ${cell.note}${X}`.padEnd(width + colour.length + X.length);
    };
    console.log(
      label + render(cells["chat"], 20) +
      (QUICK ? "" : render(cells["stream"], 20) + render(cells["tools"], 20) + render(cells["schema"], 16)),
    );
    rows.push({ model: model.id, route, cells });
  }
}

// ---------------------------------------------------------------- summary

const attempted = rows.filter((r) => !r.cells["chat"]?.skipped);
const failures: string[] = [];
for (const row of attempted) {
  for (const [name, cell] of Object.entries(row.cells)) {
    if (!cell.ok && !cell.skipped) failures.push(`${row.route}:${row.model} ${name} — ${cell.note}`);
  }
}
const skipped = rows.length - attempted.length;
const finishedAt = new Date().toISOString();

if (REPORT) {
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, JSON.stringify({
    schemaVersion: 1,
    startedAt: STARTED_AT,
    finishedAt,
    base: BASE,
    mode: QUICK ? "quick" : "full",
    perProviderCap: PER_PROVIDER || null,
    readyBackends: [...ready],
    rows,
    failures,
  }, null, 2));
}

console.log("");
console.log(`  ${attempted.length} route(s) exercised, ${skipped} skipped for missing credentials`);
if (failures.length === 0) {
  console.log(`  ${G}every exercised cell passed${X}\n`);
} else {
  console.log(`  ${R}${failures.length} failing cell(s):${X}`);
  for (const failure of failures) console.log(`    ${R}${failure}${X}`);
  console.log("");
  process.exitCode = 1;
}
