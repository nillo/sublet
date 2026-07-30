/**
 * Shared HTTP mechanics: bounded bodies, wire envelopes and path/dialect
 * normalisation. Handlers own domain behaviour; this module owns sockets.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { anthropicErrorEnvelope, anthropicErrorType } from "../anthropic/respond.ts";
import { ProxyError, badRequest, payloadTooLarge } from "../errors.ts";
import type { Logger } from "../runtime/log.ts";

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

export function sendError(
  res: ServerResponse,
  error: ProxyError,
  log: Logger,
  anthropic = false,
): void {
  if (res.headersSent) {
    try {
      if (anthropic) {
        const payload = { type: "error", error: { type: anthropicErrorType(error.status), message: error.message } };
        res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify(error.toEnvelope())}\n\n`);
        res.write("data: [DONE]\n\n");
      }
    } catch { /* connection already gone */ }
    return void res.end();
  }

  const headers: Record<string, string> = {};
  if (error.retryAfterSeconds != null) headers["retry-after"] = String(Math.ceil(error.retryAfterSeconds));
  if (error.code === "payload_too_large") headers["connection"] = "close";
  log[error.status >= 500 ? "error" : "info"]("request failed", {
    status: error.status, code: error.code, message: error.message,
  });
  sendJson(
    res,
    error.status,
    anthropic ? anthropicErrorEnvelope(anthropicErrorType(error.status), error.message) : error.toEnvelope(),
    headers,
  );
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        req.pause();
        reject(payloadTooLarge(`request body exceeds the ${maxBytes}-byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export function parseJsonObject<T extends object>(raw: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("request body is not valid JSON", "invalid_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("request body must be a JSON object", "invalid_body");
  }
  return parsed as T;
}

/** Claude Code rejects an OpenRouter-shaped catalogue. */
export function isAnthropicClient(req: IncomingMessage): boolean {
  return req.headers["anthropic-version"] !== undefined || req.headers["x-api-key"] !== undefined;
}

/** Strip the optional `/api` prefix so both dialects hit the same handlers. */
export function canonicalPath(pathname: string): string {
  return pathname.startsWith("/api/v1/") ? pathname.slice(4) : pathname;
}
