/**
 * Local sink that records a privacy-safe HTTP request shape from CLIs.
 *
 * Point each CLI at http://127.0.0.1:<port> via its base-URL env/config, fire
 * one minimal completion, then dump allowlisted identity headers plus a
 * value-free body shape to artifacts/cli-header-capture.json. Artifacts are
 * intentionally ignored by git; promote only a reviewed synthetic fixture.
 *
 * Usage:
 *   bun run scripts/capture-cli-headers.ts [--port 9876] [--serve-only]
 *   bun run scripts/capture-cli-headers.ts --run-all
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { describeCapturedBody, redactCaptureHeaders } from "./capture-redaction.ts";

const ROOT = join(import.meta.dir, "..");
const OUT = process.env["CAPTURE_REPORT"] ??
  join(ROOT, "artifacts/cli-header-capture.json");
function resolvePort(): number {
  const env = process.env["CAPTURE_PORT"];
  if (env && /^\d+$/.test(env)) return Number(env);
  const idx = process.argv.indexOf("--port");
  if (idx >= 0) {
    const raw = process.argv[idx + 1];
    if (raw && /^\d+$/.test(raw)) return Number(raw);
  }
  return 9876;
}
const PORT = resolvePort();

export interface CapturedRequest {
  at: string;
  method: string;
  url: string;
  path: string;
  host: string | null;
  headers: Record<string, string>;
  /** Value-free body shape: object keys retained, primitive values replaced. */
  bodyPreview: unknown;
  rawBodyBytes: number;
  client: string | null;
}

const captures: CapturedRequest[] = [];
const waiters: Array<() => void> = [];

function notify(): void {
  for (const w of waiters.splice(0)) w();
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text().catch(() => "");
    const headers = redactCaptureHeaders(req.headers);
    const capture: CapturedRequest = {
      at: new Date().toISOString(),
      method: req.method,
      url: `${url.origin}${url.pathname}`,
      path: url.pathname,
      host: req.headers.get("host"),
      headers,
      bodyPreview: describeCapturedBody(text),
      rawBodyBytes: new TextEncoder().encode(text).length,
      client: headers["user-agent"] ?? headers["originator"] ?? null,
    };
    captures.push(capture);
    console.error(
      `[capture] ${capture.method} ${capture.path} headers=${Object.keys(capture.headers).length} body=${capture.rawBodyBytes}B ua=${capture.client ?? "-"}`,
    );
    notify();

    // Minimal responses so CLIs fail fast without hanging on streams.
    if (url.pathname.endsWith("/models") || url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [{ id: "capture-dummy", object: "model" }],
      });
    }

    // Anthropic messages shape
    if (url.pathname.includes("/messages") || url.pathname.includes("/v1/messages")) {
      return Response.json({
        id: "msg_capture",
        type: "message",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }

    // OpenAI chat / responses — return a tiny non-stream completion-like body
    if (url.pathname.includes("/responses")) {
      // Codex + Grok want SSE; include input_tokens_details for Grok deserializers.
      const sse = [
        'event: response.created',
        'data: {"type":"response.created","response":{"id":"resp_capture","status":"in_progress"}}',
        "",
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"OK"}',
        "",
        'event: response.completed',
        'data: {"type":"response.completed","response":{"id":"resp_capture","status":"completed","model":"gpt-5.6-sol","usage":{"input_tokens":1,"input_tokens_details":{"cached_tokens":0},"output_tokens":1,"output_tokens_details":{"reasoning_tokens":0}},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"OK"}]}]}}',
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      return new Response(sse, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }

    // Chat completions — honour stream if the CLI asked for it (Grok does).
    let wantsStream = false;
    try {
      const body = text ? JSON.parse(text) as { stream?: boolean } : {};
      wantsStream = body.stream === true;
    } catch { /* non-json */ }
    if (wantsStream) {
      const sse = [
        'data: {"id":"chatcmpl-capture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}',
        "",
        'data: {"id":"chatcmpl-capture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      return new Response(sse, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    return Response.json({
      id: "chatcmpl-capture",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  },
});

console.error(`[capture] listening on http://127.0.0.1:${server.port}`);

function waitForCapture(timeoutMs: number, before: number): Promise<boolean> {
  if (captures.length > before) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const i = waiters.indexOf(done);
      if (i >= 0) waiters.splice(i, 1);
      resolve(captures.length > before);
    }, timeoutMs);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    waiters.push(done);
  });
}

async function run(
  label: string,
  cmd: string[],
  env: Record<string, string>,
  timeoutMs = 45_000,
): Promise<{ ok: boolean; exitCode: number | null; stderrBytes: number; stdoutBytes: number }> {
  const before = captures.length;
  console.error(`\n[run] ${label}: ${cmd.join(" ")}`);
  const child = spawn(cmd[0]!, cmd.slice(1), {
    env: { ...process.env, ...env, NO_COLOR: "1" },
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d) => { stdout += String(d); });
  child.stderr?.on("data", (d) => { stderr += String(d); });

  const result = await Promise.race([
    new Promise<{ code: number | null }>((resolve) => {
      child.on("close", (code) => resolve({ code }));
    }),
    new Promise<{ code: number | null }>((resolve) => {
      setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000);
        resolve({ code: null });
      }, timeoutMs);
    }),
  ]);

  await waitForCapture(3_000, before);
  const got = captures.length > before;
  console.error(`[run] ${label}: exit=${result.code} captured=${got} (+${captures.length - before})`);
  if (!got) {
    console.error(`[run] ${label}: no request captured; stdout=${stdout.length}B stderr=${stderr.length}B`);
  }
  return {
    ok: got,
    exitCode: result.code,
    stderrBytes: stderr.length,
    stdoutBytes: stdout.length,
  };
}

async function runAll(): Promise<void> {
  const base = `http://127.0.0.1:${server.port}`;
  type RunResult = Awaited<ReturnType<typeof run>>;
  interface CaptureReport {
    capturedAt: string;
    captureBase: string;
    hosts: Record<string, string>;
    runs: Record<string, RunResult>;
  }
  const report: CaptureReport = {
    capturedAt: new Date().toISOString(),
    captureBase: base,
    hosts: {
      claude: basename(process.env["CLAUDE_BIN"] ?? "claude"),
      codex: basename(process.env["CODEX_BIN"] ?? "codex"),
      grok: basename(process.env["GROK_BIN"] ?? "grok"),
      opencode: basename(process.env["OPENCODE_BIN"] ?? "opencode"),
    },
    runs: {},
  };

  // ---- Claude Code (uses ANTHROPIC_BASE_URL) --------------------------------
  // Not --bare: bare skips OAuth and only accepts ANTHROPIC_API_KEY.
  report.runs["claude"] = await run(
    "claude",
    [
      "claude", "-p", "Reply with exactly: OK",
      "--dangerously-skip-permissions",
      "--max-turns", "1",
      "--output-format", "json",
      "--model", "haiku",
    ],
    {
      ANTHROPIC_BASE_URL: base,
      CLAUDE_CODE_API_BASE_URL: base,
      // Avoid browser/chrome side traffic
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    60_000,
  );

  // ---- Codex (ChatGPT backend; try config base URL overrides) --------------
  // The native client may ignore openai base for ChatGPT accounts; still try.
  report.runs["codex"] = await run(
    "codex",
    [
      "codex", "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "-m", "gpt-5.6-sol",
      "Reply with exactly: OK",
    ],
    {
      // Common OpenAI SDK knobs — if ignored, capture stays empty and we note it.
      OPENAI_BASE_URL: `${base}/v1`,
      CODEX_API_BASE_URL: base,
      RUST_LOG: "codex_core=debug,codex_api=debug,info",
    },
    60_000,
  );

  // Force OpenAI-compatible base so we see completion headers on our sink.
  report.runs["codex-config"] = await run(
    "codex-config",
    [
      "codex", "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c", `openai_base_url="${base}/v1"`,
      "-c", `model_provider="openai"`,
      "Reply with exactly: OK",
    ],
    { OPENAI_BASE_URL: `${base}/v1` },
    45_000,
  );

  // ChatGPT subscription surface (plugins/settings often hit this base).
  report.runs["codex-chatgpt"] = await run(
    "codex-chatgpt",
    [
      "codex", "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c", `chatgpt_base_url="${base}"`,
      "-m", "gpt-5.6-sol",
      "Reply with exactly: OK",
    ],
    {},
    45_000,
  );

  // ---- Grok (GROK_CLI_CHAT_PROXY_BASE_URL) ---------------------------------
  // Headless single-turn is `-p` / `--single`, not `--print`.
  report.runs["grok"] = await run(
    "grok",
    [
      "grok",
      "-p", "Reply with exactly: OK",
      "--max-turns", "1",
      "--always-approve",
      "--output-format", "json",
    ],
    {
      GROK_CLI_CHAT_PROXY_BASE_URL: `${base}/v1`,
      XAI_API_BASE_URL: `${base}/v1`,
    },
    35_000,
  );

  // ---- OpenCode: z.ai coding plan if present, else any OPENAI_BASE_URL path --
  report.runs["opencode"] = await run(
    "opencode",
    [
      "opencode", "run",
      "--format", "json",
      "-m", "zai-coding-plan/glm-5.2",
      "Reply with exactly: OK",
    ],
    {
      // Override z.ai base so traffic hits our sink (OpenCode provider options
      // vary; base URL env is best-effort — also try generic OpenAI base).
      OPENAI_BASE_URL: `${base}/v1`,
      ANTHROPIC_BASE_URL: base,
      OPENCODE_DISABLE_TELEMETRY: "1",
    },
    35_000,
  );

  // OpenCode second shot: force openai-compatible provider via env if supported
  report.runs["opencode-openai"] = await run(
    "opencode-openai",
    [
      "opencode", "run",
      "--format", "json",
      "-m", "openai/gpt-4o-mini",
      "Reply with exactly: OK",
    ],
    {
      OPENAI_BASE_URL: `${base}/v1`,
      OPENAI_API_KEY: "sk-capture-dummy",
      OPENCODE_DISABLE_TELEMETRY: "1",
    },
    35_000,
  );

  // Group captures by first path segment / client fingerprint for readability
  const payload = {
    ...report,
    captureCount: captures.length,
    captures,
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.error(`\n[capture] wrote ${captures.length} request(s) → ${OUT}`);

  // Human summary of identity headers
  console.log("\n=== identity header summary ===");
  for (const c of captures) {
    const interesting = [
      "user-agent", "authorization", "x-api-key", "anthropic-version", "anthropic-beta",
      "x-app", "x-app-name", "x-app-ver", "originator", "session_id", "chatgpt-account-id",
      "openai-beta", "x-grok-client-version", "x-grok-client-identifier", "x-grok-client-mode",
      "x-grok-client-surface", "http-referer", "x-title", "content-type", "accept",
    ];
    const id: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.headers)) {
      if (interesting.includes(k.toLowerCase()) || k.toLowerCase().startsWith("x-")) {
        id[k] = v;
      }
    }
    console.log(JSON.stringify({ path: c.path, method: c.method, identity: id }, null, 2));
  }

  server.stop(true);
  process.exit(captures.length > 0 ? 0 : 1);
}

const serveOnly = process.argv.includes("--serve-only");
const runAllFlag = process.argv.includes("--run-all") || !serveOnly;

if (serveOnly) {
  console.error("[capture] --serve-only: waiting for traffic (ctrl-c to stop)");
  process.on("SIGINT", () => {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify({ captures }, null, 2));
    console.error(`wrote ${OUT}`);
    process.exit(0);
  });
} else if (runAllFlag) {
  await runAll();
}
