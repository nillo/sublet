/**
 * Phase 0 follow-up: verify the non-Anthropic subscription backends.
 *
 * Three of the four credential sources speak OpenAI's dialect natively, which
 * makes them near-passthrough. This confirms endpoint + auth + model ids, and
 * measures each one's structured-output ceiling — the constraint that decides
 * which backend can run a large-schema workload on the strict path.
 *
 *   z.ai   GLM coding plan   api.z.ai/api/coding/paas/v4      key from opencode auth.json
 *   grok   Grok Build        cli-chat-proxy.grok.com/v1       OIDC token from ~/.grok/auth.json
 *   codex  ChatGPT sub       chatgpt.com/backend-api/codex    OAuth from ~/.codex/auth.json
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeForAnthropic } from "../src/backends/anthropic/schema.ts";

const FIXTURE_DIR = join(import.meta.dir, "..", "test", "fixtures");

// ------------------------------------------------------------- credentials

function zaiKey(): string | null {
  for (const path of [
    join(homedir(), ".local", "share", "opencode", "auth.json"),
    join(homedir(), ".config", "opencode", "auth.json"),
  ]) {
    try {
      const auth = JSON.parse(readFileSync(path, "utf8")) as Record<string, { type?: string; key?: string }>;
      for (const name of ["zai-coding-plan", "zai"]) {
        const key = auth[name]?.key;
        if (typeof key === "string" && key.length > 8) return key;
      }
    } catch { /* try next */ }
  }
  return process.env["ZAI_API_KEY"] ?? process.env["ZHIPU_API_KEY"] ?? null;
}

function grokToken(): { token: string; expiresAt: string | null } | null {
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".grok", "auth.json"), "utf8")) as
      Record<string, { key?: string; expires_at?: string; auth_mode?: string }>;
    // Entries are keyed by "<issuer>::<client-id>". Take the freshest usable one.
    let best: { token: string; expiresAt: string | null } | null = null;
    for (const entry of Object.values(auth)) {
      if (typeof entry?.key !== "string") continue;
      const expiresAt = entry.expires_at ?? null;
      if (!best || (expiresAt && best.expiresAt && expiresAt > best.expiresAt)) {
        best = { token: entry.key, expiresAt };
      }
    }
    return best;
  } catch {
    return null;
  }
}

function codexAuth(): { token: string; accountId: string } | null {
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".codex", "auth.json"), "utf8")) as
      { tokens?: { access_token?: string; account_id?: string } };
    const token = auth.tokens?.access_token;
    const accountId = auth.tokens?.account_id;
    if (!token || !accountId) return null;
    return { token, accountId };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- probes

interface Finding {
  backend: string;
  check: string;
  status: number | string;
  ok: boolean;
  note: string;
}
const findings: Finding[] = [];

function record(f: Finding): void {
  findings.push(f);
  const mark = f.ok ? "[32m ok [0m" : "[31mFAIL[0m";
  console.log(`  ${mark} ${f.check.padEnd(30)} ${String(f.status).padEnd(5)} ${f.note}`);
}

const fixtures = JSON.parse(readFileSync(join(FIXTURE_DIR, "openra-schemas.json"), "utf8")) as
  Record<string, unknown>;
const { schema: bigSchema } = sanitizeForAnthropic(fixtures["AgentActionBatchSchema"]);
const smallSchema = {
  type: "object",
  properties: { name: { type: "string" }, cost: { type: "integer" } },
  required: ["name", "cost"],
  additionalProperties: false,
} as const;

/** Probe any OpenAI-compatible chat endpoint. */
async function probeOpenAICompatible(
  label: string,
  baseUrl: string,
  token: string,
  model: string,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  console.log(`\n${label}  ${baseUrl}`);
  const post = async (body: Record<string, unknown>) => {
    try {
      const r = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extraHeaders },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      let json: unknown;
      try { json = JSON.parse(text); } catch { json = { __raw: text.slice(0, 300) }; }
      return { status: r.status, json };
    } catch (error) {
      return { status: "NETERR" as const, json: { error: String(error) } };
    }
  };
  const content = (j: unknown) =>
    (j as { choices?: Array<{ message?: { content?: string } }> })?.choices?.[0]?.message?.content ?? "";
  const errOf = (j: unknown) => {
    const e = (j as { error?: { message?: string } | string })?.error;
    return (typeof e === "string" ? e : e?.message ?? JSON.stringify(j)).slice(0, 100);
  };

  // 1. baseline
  {
    const { status, json } = await post({
      model, max_tokens: 32, messages: [{ role: "user", content: "Reply with exactly: OK" }],
    });
    record({
      backend: label, check: "baseline chat/completions", status, ok: status === 200,
      note: status === 200 ? `text=${JSON.stringify(content(json).slice(0, 30))}` : errOf(json),
    });
    if (status !== 200) return; // no point probing further
  }

  // 2. small json_schema
  {
    const { status, json } = await post({
      model, max_tokens: 256,
      messages: [{ role: "user", content: "Emit a unit named Rifle Infantry costing 100." }],
      response_format: { type: "json_schema", json_schema: { name: "unit", strict: true, schema: smallSchema } },
    });
    let parsed = false;
    try { JSON.parse(content(json)); parsed = true; } catch { /* not json */ }
    record({
      backend: label, check: "json_schema (small)", status, ok: status === 200 && parsed,
      note: status === 200 ? `parsed=${parsed} ${JSON.stringify(content(json).slice(0, 50))}` : errOf(json),
    });
  }

  // 3. the 10.8KB schema — does this backend have a grammar ceiling too?
  {
    const { status, json } = await post({
      model, max_tokens: 2048,
      messages: [{ role: "user", content: "decisionId=probe-1 observedSequence=1 observedWorldTick=100. One rifle infantry at (10,10). Move to (12,12)." }],
      response_format: { type: "json_schema", json_schema: { name: "batch", strict: true, schema: bigSchema } },
    });
    let parsed = false;
    try { JSON.parse(content(json)); parsed = true; } catch { /* not json */ }
    record({
      backend: label, check: "json_schema (10.8KB)", status, ok: status === 200 && parsed,
      note: status === 200 ? `parsed=${parsed} — NO grammar ceiling` : errOf(json),
    });
  }

  // 4. tool calling
  {
    const { status, json } = await post({
      model, max_tokens: 256,
      messages: [{ role: "user", content: "What is the weather in Paris?" }],
      tools: [{
        type: "function",
        function: {
          name: "get_weather", description: "Get weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      }],
    });
    const calls = (json as { choices?: Array<{ message?: { tool_calls?: unknown[] } }> })
      ?.choices?.[0]?.message?.tool_calls;
    record({
      backend: label, check: "tool calling", status, ok: status === 200 && Array.isArray(calls) && calls.length > 0,
      note: status === 200 ? `tool_calls=${Array.isArray(calls) ? calls.length : 0}` : errOf(json),
    });
  }

  // 5. does it report usage?
  {
    const { status, json } = await post({
      model, max_tokens: 16, messages: [{ role: "user", content: "hi" }],
    });
    const usage = (json as { usage?: Record<string, unknown> })?.usage;
    record({
      backend: label, check: "usage reporting", status, ok: status === 200 && usage != null,
      note: usage ? JSON.stringify(usage).slice(0, 90) : "no usage block",
    });
  }
}

// --------------------------------------------------------------------- run

console.log("sublet — backend probe (z.ai · grok · codex)");

const zai = zaiKey();
if (zai) {
  console.log(`\ncredential: z.ai key ${zai.slice(0, 6)}…${zai.slice(-4)} (opencode auth.json)`);
  await probeOpenAICompatible("z.ai", "https://api.z.ai/api/coding/paas/v4", zai, "glm-5.2");
} else {
  record({ backend: "z.ai", check: "credential", status: "-", ok: false, note: "no key found" });
}

const grok = grokToken();
if (grok) {
  const left = grok.expiresAt ? Math.round((Date.parse(grok.expiresAt) - Date.now()) / 60000) : null;
  console.log(`\ncredential: grok OIDC token (${grok.token.length} chars)${left != null ? `, expires in ${left} min` : ""}`);
  await probeOpenAICompatible("grok", "https://cli-chat-proxy.grok.com/v1", grok.token, "grok-4.5");
} else {
  record({ backend: "grok", check: "credential", status: "-", ok: false, note: "no ~/.grok/auth.json entry" });
}

// Codex speaks the Responses API, not chat/completions — probe it separately.
const codex = codexAuth();
if (codex) {
  console.log(`\ncredential: codex OAuth (account ${codex.accountId.slice(0, 8)}…)`);
  console.log("\ncodex  https://chatgpt.com/backend-api/codex/responses");
  try {
    const r = await fetch("https://chatgpt.com/backend-api/codex/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${codex.token}`,
        "chatgpt-account-id": codex.accountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        session_id: crypto.randomUUID(),
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: "gpt-5.6",
        instructions: "You are a helpful assistant.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly: OK" }] }],
        store: false,
        stream: true,
      }),
    });
    const text = await r.text();
    const done = text.includes("response.completed") || text.includes("output_text");
    record({
      backend: "codex", check: "responses (SSE)", status: r.status, ok: r.status === 200 && done,
      note: r.status === 200 ? `sse bytes=${text.length} completed=${done}` : text.slice(0, 110).replace(/\s+/g, " "),
    });
  } catch (error) {
    record({ backend: "codex", check: "responses (SSE)", status: "NETERR", ok: false, note: String(error).slice(0, 90) });
  }
} else {
  record({ backend: "codex", check: "credential", status: "-", ok: false, note: "no ~/.codex/auth.json tokens" });
}

writeFileSync(
  join(FIXTURE_DIR, "probe-backends.json"),
  JSON.stringify({ probedAt: new Date().toISOString(), findings }, null, 2),
);
console.log(`\n${"─".repeat(62)}`);
const failed = findings.filter((f) => !f.ok);
console.log(`fixtures written: test/fixtures/probe-backends.json`);
console.log(failed.length === 0 ? "[32mall backend probes passed[0m" : `[33m${failed.length} check(s) failed — see table above[0m`);
