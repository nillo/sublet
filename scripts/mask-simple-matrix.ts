/**
 * Simple live chat probe for every catalogue model on its primary adapter.
 *
 * This verifies application-level success only. The proxy does not expose
 * outbound headers, so this script cannot prove that optional header emulation
 * was enabled or that it matched a provider CLI.
 *
 *   SUBLET_MASK=1 SUBLET_METERED_FALLBACK=0 bun run src/cli.ts serve
 *   bun run scripts/mask-simple-matrix.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { MODELS } from "../src/catalog/models.ts";
const BASE = process.env["SUBLET_BASE"] ?? "http://127.0.0.1:8788";
const OUT = process.env["REPORT"] ?? "artifacts/mask-simple-matrix.json";
const MASK_NOTE =
  "not observable over HTTP; start the proxy with SUBLET_MASK=1 or --mask";

interface Row {
  model: string;
  backend: string;
  status: number;
  ok: boolean;
  content: string;
  ms: number;
  routed_backend: string | null;
  upstream: string | null;
  error: string | null;
}

async function probe(model: string, backend: string): Promise<Row> {
  const started = Date.now();
  try {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sublet-provider": backend,
      },
      body: JSON.stringify({
        model,
        max_tokens: 32,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = { __raw: text.slice(0, 200) };
    }
    const content = String(json?.choices?.[0]?.message?.content ?? "").trim();
    const sublet = json?.sublet ?? {};
    return {
      model,
      backend,
      status: res.status,
      ok: res.status === 200 && content.length > 0,
      content: content.slice(0, 60),
      ms: Date.now() - started,
      routed_backend: sublet.backend ?? null,
      upstream: sublet.upstream_model ?? null,
      error:
        json?.error?.message?.slice?.(0, 160) ??
        (res.status === 200 ? null : text.slice(0, 160)),
    };
  } catch (error) {
    return {
      model,
      backend,
      status: 0,
      ok: false,
      content: "",
      ms: Date.now() - started,
      routed_backend: null,
      upstream: null,
      error: String(error).slice(0, 160),
    };
  }
}

const health = await fetch(`${BASE}/healthz`).then((r) => r.json()).catch((e) => ({ error: String(e) }));
console.log("mask:", MASK_NOTE);
console.log("health:", JSON.stringify(health));
console.log("base:", BASE);
console.log("");
console.log(
  "model".padEnd(30) +
    "adapter".padEnd(12) +
    "st".padStart(4) +
    "ms".padStart(7) +
    "  result",
);
console.log("-".repeat(96));

const results: Row[] = [];
for (const m of MODELS) {
  const r = await probe(m.id, m.backend);
  results.push(r);
  const mark = r.ok ? "\x1b[32mOK  \x1b[0m" : "\x1b[31mFAIL\x1b[0m";
  const detail = r.ok
    ? `${JSON.stringify(r.content)}  route=${r.routed_backend}/${r.upstream}`
    : (r.error ?? "unknown");
  console.log(
    `${m.id.padEnd(30)}${m.backend.padEnd(12)}${String(r.status).padStart(4)}${String(r.ms).padStart(7)}  ${mark} ${detail}`,
  );
}

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log("-".repeat(96));
console.log(`${pass}/${results.length} passed · ${fail} failed`);

const by = new Map<string, Row[]>();
for (const r of results) {
  const list = by.get(r.backend) ?? [];
  list.push(r);
  by.set(r.backend, list);
}
console.log("\nby adapter:");
for (const [backend, rows] of by) {
  const ok = rows.filter((r) => r.ok).length;
  console.log(`  ${backend.padEnd(12)} ${ok}/${rows.length}`);
}

mkdirSync("artifacts", { recursive: true });
writeFileSync(
  OUT,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      base: BASE,
      mask: { expected: true, verified: false, note: MASK_NOTE },
      health,
      results,
      summary: { pass, fail, total: results.length },
    },
    null,
    2,
  ),
);
console.log(`\nwrote ${OUT}`);
process.exit(fail > 0 ? 1 : 0);
