/**
 * Inbound HTTP trust boundary.
 *
 * Loopback is a network location, not an authentication mechanism: browsers
 * can send requests to it and DNS rebinding can put an attacker-controlled
 * hostname on a loopback socket. These checks run before body parsing or route
 * resolution so a rejected browser request cannot spend provider quota.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ProxyConfig } from "../config.ts";
import { forbidden, unauthorized, unsupportedMediaType } from "../errors.ts";

function providedToken(req: IncomingMessage): string {
  const authorization = req.headers.authorization;
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  const apiKey = req.headers["x-api-key"];
  return bearer || (typeof apiKey === "string" ? apiKey : "");
}

/** Compare fixed-size digests so token length does not create a timing branch. */
export function tokenMatches(expected: string, provided: string): boolean {
  const expectedHash = createHash("sha256").update(expected).digest();
  const providedHash = createHash("sha256").update(provided).digest();
  return timingSafeEqual(expectedHash, providedHash);
}

/** True for tokenless loopback mode or when the request supplied the configured token. */
export function hasValidAuth(config: Pick<ProxyConfig, "token">, req: IncomingMessage): boolean {
  if (!config.token) return true;
  const provided = providedToken(req);
  return provided.length > 0 && tokenMatches(config.token, provided);
}

export function checkAuth(config: Pick<ProxyConfig, "token">, req: IncomingMessage): void {
  if (hasValidAuth(config, req)) return;
  throw unauthorized("missing or invalid credential (Authorization: Bearer … or x-api-key)");
}

function hostAndPort(raw: string): { hostname: string; port: number | null } | null {
  if (raw.length === 0 || /[\s/@]/.test(raw)) return null;
  if (raw.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(raw);
    if (!match?.[1]) return null;
    return {
      hostname: match[1].toLowerCase(),
      port: match[2] ? Number.parseInt(match[2], 10) : null,
    };
  }

  const parts = raw.split(":");
  if (parts.length > 2) return null;
  const hostname = parts[0]?.toLowerCase();
  if (!hostname) return null;
  return {
    hostname,
    port: parts[1] ? Number.parseInt(parts[1], 10) : null,
  };
}

function assertLoopbackHost(req: IncomingMessage): void {
  const raw = req.headers.host;
  const parsed = typeof raw === "string" ? hostAndPort(raw) : null;
  const loopback = parsed &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1");
  const localPort = req.socket.localPort;
  const rightPort = parsed?.port == null || localPort == null || parsed.port === localPort;
  if (!loopback || !rightPort) {
    throw forbidden(
      "unexpected Host header for a tokenless loopback request",
      "host_not_allowed",
    );
  }
}

function assertNonBrowser(req: IncomingMessage): void {
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
    throw forbidden(
      "browser-origin requests are disabled; use a local API client",
      "browser_request_forbidden",
    );
  }
}

function assertJson(req: IncomingMessage): void {
  const raw = req.headers["content-type"];
  const mediaType = typeof raw === "string" ? raw.split(";", 1)[0]?.trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    throw unsupportedMediaType("completion requests require Content-Type: application/json");
  }
}

/** Policy shared by every quota-spending POST route. */
export function enforceCompletionRequestPolicy(
  config: Pick<ProxyConfig, "token">,
  req: IncomingMessage,
): void {
  assertNonBrowser(req);
  if (!config.token) assertLoopbackHost(req);
  assertJson(req);
}
