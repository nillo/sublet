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
];

export function redact(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, "[REDACTED]");
  return output;
}

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 } as const;

export interface Logger {
  error(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
}

function format(message: string, fields?: Record<string, unknown>): string {
  if (!fields || Object.keys(fields).length === 0) return redact(message);
  const rendered = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ");
  return redact(`${message}  ${rendered}`);
}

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
