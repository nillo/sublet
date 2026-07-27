/**
 * Redacting logger.
 *
 * Everything written here may end up in a terminal, a file, or a pasted bug
 * report, and this process handles four live subscription credentials. So
 * redaction happens at the sink rather than at each call site — a call site
 * that forgets is the whole problem.
 */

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

/** For call sites that resolve routes outside a server — tests, `sublet models`. */
export const nullLogger: Logger = {
  error: () => {},
  info: () => {},
  debug: () => {},
};

export function createLogger(config: Pick<ProxyConfig, "logLevel">): Logger {
  const threshold = LEVELS[config.logLevel] ?? LEVELS.info;
  const emit = (level: keyof typeof LEVELS, message: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[level] > threshold) return;
    const line = format(message, fields);
    if (level === "error") console.error(line);
    else console.log(line);
  };
  return {
    error: (message, fields) => emit("error", message, fields),
    info: (message, fields) => emit("info", message, fields),
    debug: (message, fields) => emit("debug", message, fields),
  };
}
