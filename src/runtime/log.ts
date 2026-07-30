/**
 * Redacting logger.
 *
 * Everything written here may end up in a terminal, a file, or a pasted bug
 * report, and this process handles four live subscription credentials. So
 * redaction happens at the sink rather than at each call site — a call site
 * that forgets is the whole problem.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ProxyConfig } from "../config.ts";

const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-oat[A-Za-z0-9_-]+/g,     // Claude OAuth access token
  /sk-ant-ort[A-Za-z0-9_-]+/g,     // Claude OAuth refresh token
  /sk-ant-api[A-Za-z0-9_-]+/g,     // Anthropic API key
  /sk-or-v1-[A-Za-z0-9_-]+/g,      // OpenRouter
  /sk-proj-[A-Za-z0-9_-]+/g,       // OpenAI project key
  /\brt\.[A-Za-z0-9_.-]{10,}/g,    // Codex refresh token
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // any JWT (grok OIDC, codex id_token)
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
  // Not credentials this proxy holds, but a caller can route arbitrary text
  // through a log line (see `sanitize`), and a leaked third-party token is
  // just as bad in a pasted bug report.
  //
  // Deliberately unanchored: `\b` fails when a token is glued to surrounding
  // word characters (`…xxxghp_AAAA…`), which is exactly the shape an attacker
  // controls. These prefixes are distinctive enough that a false positive needs
  // the literal prefix plus a full-length token body inside another word.
  /gh[pousr]_[A-Za-z0-9]{16,}/g,          // GitHub token
  /github_pat_[A-Za-z0-9_]{20,}/g,        // GitHub fine-grained PAT
  /(?:AKIA|ASIA)[A-Z0-9]{16}/g,           // AWS access key id
  /AIza[A-Za-z0-9_-]{35}/g,               // Google API key
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,        // Slack
];

/**
 * Secrets identified by the name they are filed under rather than their shape.
 *
 * Best-effort, and deliberately an explicit key list rather than a wildcard:
 * `[\w]*token` would swallow `max_tokens=4096`, which is one of our own fields.
 * The `\b` anchor is what keeps `max_tokens`/`prompt_tokens` out, since `_` is a
 * word character and so offers no boundary before `token`.
 */
const SENSITIVE_ASSIGNMENT =
  /\b(access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|api[_-]?key|secret[_-]?key|private[_-]?key|password|passwd|passphrase|secret|token|authorization)("?\s*[=:]\s*"?)([^"\s,}]{3,})/gi;
const SENSITIVE_KEY =
  /^(access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|api[_-]?key|secret[_-]?key|private[_-]?key|password|passwd|passphrase|secret|token|authorization)$/i;

export function redact(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, "[REDACTED]");
  // Keep the key visible: `token=[REDACTED]` still tells an operator what was
  // there, which wiping the whole match does not.
  output = output.replace(SENSITIVE_ASSIGNMENT, (_match, key: string, sep: string) =>
    `${key}${sep}[REDACTED]`);
  return output;
}

/** Longest a single rendered value may be before it is clipped. */
const MAX_VALUE_CHARS = 512;

/**
 * Everything that can end a line or reorder one visually.
 *
 * C0/DEL/C1 covers `\n` and ESC (which is what makes ANSI inert). The three
 * Unicode ranges are not optional extras: U+2028/U+2029 are line terminators to
 * JavaScript itself and to many log viewers, and the bidi overrides can make a
 * rendered line read in an order the bytes do not support.
 */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function escapeUnsafe(input: string): string {
  return input.replace(UNSAFE_CHARS, (char) => {
    switch (char) {
      case "\n": return "\\n";
      case "\r": return "\\r";
      case "\t": return "\\t";
      default: {
        const code = char.charCodeAt(0);
        return code > 0xff
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : `\\x${code.toString(16).padStart(2, "0")}`;
      }
    }
  });
}

function clip(input: string): string {
  // Iterate code points, not UTF-16 units — slicing at 512 units can otherwise
  // cut an emoji in half and emit a lone surrogate.
  const points = Array.from(input);
  if (points.length <= MAX_VALUE_CHARS) return input;
  return `${points.slice(0, MAX_VALUE_CHARS).join("")}…[+${points.length - MAX_VALUE_CHARS} chars]`;
}

/**
 * Make an arbitrary string safe to occupy part of one log line.
 *
 * Model ids, error messages and provider names are caller-controlled, and the
 * renderer below joins fields with spaces onto a single line. Without this, a
 * newline inside any of them forges a second, fully-formed log record — so a
 * caller could write `status=200 code=ok` into an operator's log by naming a
 * model with a newline in it. Escape rather than strip, so the original value
 * stays legible to whoever is reading the line.
 */
export function sanitize(input: string): string {
  return clip(escapeUnsafe(input));
}

/**
 * Redact, then escape, then clip — in that order.
 *
 * Order matters: clipping first can cut a recognized token below the length its
 * pattern requires, so the fragment stops matching and the surviving prefix is
 * still secret.
 */
function protect(input: string): string {
  return sanitize(redact(input));
}

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 } as const;

export interface Logger {
  error(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
}

function render(value: unknown): string {
  // JSON.stringify already escapes control characters inside strings, but it
  // does not cap length and does not cover the bare-string branch — so both
  // branches go through `protect` to guarantee one physical line.
  return protect(typeof value === "string" ? value : JSON.stringify(value) ?? String(value));
}

function format(message: string, fields?: Record<string, unknown>): string {
  if (!fields || Object.keys(fields).length === 0) return protect(message);
  const rendered = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    // Keys go through the same treatment as values. No call site builds a key
    // from untrusted input today, but a sink-level guarantee that depends on
    // every caller staying disciplined is not a guarantee.
    .map(([key, value]) => `${protect(key)}=${render(value)}`)
    .join(" ");
  // Re-run redaction across the assembled line so a secret split across the
  // `key=value` join is still caught. Defence in depth; the per-part pass above
  // is what does the real work.
  return redact(`${protect(message)}  ${rendered}`);
}

const MAX_JSON_FIELDS = 64;
const MAX_JSON_LINE_BYTES = 64 * 1024;

function protectJson(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return protect(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean" || value === null) return value;
  if (value === undefined) return undefined;
  if (depth >= 3) return protect(JSON.stringify(value) ?? String(value));
  if (Array.isArray(value)) {
    return value.slice(0, MAX_JSON_FIELDS).map((entry) => protectJson(entry, depth + 1));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, MAX_JSON_FIELDS)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [
          protect(key),
          SENSITIVE_KEY.test(key) ? "[REDACTED]" : protectJson(entry, depth + 1),
        ]),
    );
  }
  return protect(String(value));
}

type LogLevel = keyof typeof LEVELS;

interface JsonLogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  fields?: Record<string, unknown>;
}

function rotate(path: string, keepFiles: number): void {
  if (keepFiles <= 0) {
    rmSync(path, { force: true });
    return;
  }
  rmSync(`${path}.${keepFiles}`, { force: true });
  for (let index = keepFiles - 1; index >= 1; index -= 1) {
    const source = `${path}.${index}`;
    if (existsSync(source)) renameSync(source, `${path}.${index + 1}`);
  }
  if (existsSync(path)) renameSync(path, `${path}.1`);
}

function jsonLine(level: LogLevel, message: string, fields?: Record<string, unknown>): string {
  const record: JsonLogRecord = {
    timestamp: new Date().toISOString(),
    level,
    event: protect(message),
    ...(fields ? { fields: protectJson(fields) as Record<string, unknown> } : {}),
  };
  let line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line) > MAX_JSON_LINE_BYTES) {
    line = `${JSON.stringify({
      timestamp: record.timestamp,
      level,
      event: record.event,
      fields_truncated: true,
    })}\n`;
  }
  return line;
}

function appendJsonLine(path: string, line: string, maxBytes: number, keepFiles: number): void {
  const directory = dirname(path);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const current = existsSync(path) ? statSync(path) : null;
  if (current && !current.isFile()) {
    const error = new Error(`JSONL log target is not a regular file: ${path}`) as NodeJS.ErrnoException;
    error.code = current.isDirectory() ? "EISDIR" : "EINVAL";
    throw error;
  }
  const currentSize = current?.size ?? 0;
  if (currentSize > 0 && currentSize + Buffer.byteLength(line) > maxBytes) {
    rotate(path, keepFiles);
  }
  const fd = openSync(path, "a", 0o600);
  try {
    chmodSync(path, 0o600);
    writeFileSync(fd, line, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** For call sites that resolve routes outside a server — tests, `sublet models`. */
export const nullLogger: Logger = {
  error: () => {},
  info: () => {},
  debug: () => {},
};

type LoggerConfig =
  Pick<ProxyConfig, "logLevel"> &
  Partial<Pick<ProxyConfig, "logFile" | "logMaxBytes" | "logKeepFiles">>;

export function createLogger(config: LoggerConfig): Logger {
  const threshold = LEVELS[config.logLevel] ?? LEVELS.info;
  let fileFailed = false;
  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[level] > threshold) return;
    const line = format(message, fields);
    if (level === "error") console.error(line);
    else console.log(line);
    if (config.logFile && !fileFailed) {
      try {
        appendJsonLine(
          config.logFile,
          jsonLine(level, message, fields),
          config.logMaxBytes ?? 10 * 1024 * 1024,
          config.logKeepFiles ?? 3,
        );
      } catch (error) {
        fileFailed = true;
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        console.error(`JSONL logging disabled path=${protect(config.logFile)} code=${protect(code)}`);
      }
    }
  };
  return {
    error: (message, fields) => emit("error", message, fields),
    info: (message, fields) => emit("info", message, fields),
    debug: (message, fields) => emit("debug", message, fields),
  };
}

export interface LogSummary {
  since: string;
  records: number;
  levels: Record<string, number>;
  statuses: Record<string, number>;
  errorCodes: Record<string, number>;
  routeFailures: Record<string, number>;
  cooldownBackends: Record<string, number>;
}

function increment(target: Record<string, number>, key: unknown): void {
  if (typeof key !== "string" && typeof key !== "number") return;
  const safe = protect(String(key));
  target[safe] = (target[safe] ?? 0) + 1;
}

/**
 * Aggregate owner-controlled JSONL records without echoing messages, model ids,
 * request ids or any other caller-provided content.
 */
export function summarizeLogFile(path: string, sinceMs = Date.now() - 24 * 60 * 60_000): LogSummary {
  const summary: LogSummary = {
    since: new Date(sinceMs).toISOString(),
    records: 0,
    levels: {},
    statuses: {},
    errorCodes: {},
    routeFailures: {},
    cooldownBackends: {},
  };
  const paths = [path];
  for (let index = 1; index <= 100 && existsSync(`${path}.${index}`); index += 1) {
    paths.push(`${path}.${index}`);
  }
  for (const candidate of paths) {
    if (!existsSync(candidate)) continue;
    let raw: string;
    try { raw = readFileSync(candidate, "utf8"); } catch { continue; }
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let record: Partial<JsonLogRecord>;
      try { record = JSON.parse(line) as Partial<JsonLogRecord>; } catch { continue; }
      const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      if (!Number.isFinite(timestamp) || timestamp < sinceMs) continue;
      summary.records += 1;
      increment(summary.levels, record.level);
      const fields = record.fields;
      if (!fields || typeof fields !== "object") continue;
      increment(summary.statuses, fields["status"]);
      increment(summary.errorCodes, fields["code"]);
      if (record.event === "route" && fields["outcome"] === "error") {
        increment(summary.routeFailures, fields["failure"] ?? "unknown");
      }
      if (typeof record.event === "string" && record.event.toLowerCase().includes("cooldown")) {
        increment(summary.cooldownBackends, fields["backend"]);
      }
    }
  }
  return summary;
}
