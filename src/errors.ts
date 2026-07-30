/**
 * The single place HTTP status codes are assigned.
 *
 * Status choice is load-bearing: real clients branch on it. An OpenAI-compatible
 * client typically treats 400 as "my request was wrong, maybe retry differently",
 * 401 as "my key is dead, stop", 402 as "out of money, stop", and 429/503 as
 * "back off and retry". Getting these wrong turns a recoverable hiccup into an
 * aborted run, so backends never pick a status directly — they throw a
 * ProxyError with an intent and this module owns the mapping.
 */

export type ProxyErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "rate_limit_error"
  | "insufficient_quota"
  | "upstream_error"
  | "timeout_error"
  | "internal_error";

export interface ProxyErrorInit {
  /** Machine-readable code, surfaced to clients as `error.code`. */
  code: string;
  /** Seconds. Emitted as an integer `Retry-After` header — some clients parse it strictly. */
  retryAfterSeconds?: number;
  /** Attached to logs, never sent to the client. */
  cause?: unknown;
  /** Provider-supplied detail, echoed so a caller can debug their own request. */
  upstreamMessage?: string;
}

export class ProxyError extends Error {
  readonly status: number;
  readonly type: ProxyErrorType;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  readonly upstreamMessage: string | undefined;

  constructor(status: number, type: ProxyErrorType, message: string, init: ProxyErrorInit) {
    super(message);
    this.name = "ProxyError";
    this.status = status;
    this.type = type;
    this.code = init.code;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.upstreamMessage = init.upstreamMessage;
    if (init.cause !== undefined) this.cause = init.cause;
  }

  /** OpenAI-shaped error envelope. Every client we care about understands this. */
  toEnvelope(): { error: { message: string; type: string; code: string } } {
    return { error: { message: this.message, type: this.type, code: this.code } };
  }
}

// ---------------------------------------------------------------- constructors

export const badRequest = (message: string, code = "invalid_request_error"): ProxyError =>
  new ProxyError(400, "invalid_request_error", message, { code });

export const unauthorized = (message: string, code = "invalid_token"): ProxyError =>
  new ProxyError(401, "authentication_error", message, { code });

export const forbidden = (message: string, code = "forbidden"): ProxyError =>
  new ProxyError(403, "permission_error", message, { code });

export const notFound = (message: string, code = "not_found"): ProxyError =>
  new ProxyError(404, "not_found_error", message, { code });

export const payloadTooLarge = (message: string): ProxyError =>
  new ProxyError(413, "invalid_request_error", message, { code: "payload_too_large" });

export const unsupportedMediaType = (message: string): ProxyError =>
  new ProxyError(415, "invalid_request_error", message, { code: "unsupported_media_type" });

export const upstream = (message: string, code = "upstream_error", cause?: unknown): ProxyError =>
  new ProxyError(502, "upstream_error", message, { code, ...(cause !== undefined ? { cause } : {}) });

export const timeout = (message: string): ProxyError =>
  new ProxyError(408, "timeout_error", message, { code: "request_timeout" });

export const internal = (message: string, cause?: unknown): ProxyError =>
  new ProxyError(500, "internal_error", message, {
    code: "internal_error",
    ...(cause !== undefined ? { cause } : {}),
  });

/**
 * Soft rate limit — the caller should wait and retry. Retry-After is clamped to
 * 300s because most clients cap their own cooldown around there anyway; a longer
 * wait is really a quota problem and should use {@link quotaExhausted} instead.
 */
export const rateLimited = (message: string, retryAfterSeconds: number): ProxyError =>
  new ProxyError(429, "rate_limit_error", message, {
    code: "rate_limit_exceeded",
    retryAfterSeconds: Math.max(1, Math.min(300, Math.ceil(retryAfterSeconds))),
  });

/**
 * The subscription window is spent. Deliberately 402, not 429.
 *
 * A subscription's 5-hour or weekly window can be hours from resetting. Clients
 * clamp 429 cooldowns to a few minutes, so reporting a multi-hour exhaustion as
 * 429 makes them spin — retrying every few minutes, failing every time, for
 * hours. 402 is understood as "stop, this won't fix itself soon".
 */
export const quotaExhausted = (message: string, resetsInSeconds?: number): ProxyError =>
  new ProxyError(402, "insufficient_quota", message, {
    code: "insufficient_quota",
    ...(resetsInSeconds !== undefined ? { retryAfterSeconds: Math.ceil(resetsInSeconds) } : {}),
  });

/** Provider is up but overloaded. Distinct from a rate limit: not the caller's fault. */
export const overloaded = (message: string, retryAfterSeconds = 5): ProxyError =>
  new ProxyError(503, "upstream_error", message, {
    code: "overloaded",
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
  });

/**
 * The client's JSON Schema cannot be compiled by this backend.
 *
 * 400 is deliberate. It is the client's schema that is out of range, and an
 * OpenAI-compatible client that sees 400 on a `response_format` request will
 * typically retry with a looser format — which is exactly the right recovery.
 * The message names the measured limit so the failure is actionable rather than
 * mysterious.
 */
export const schemaTooLarge = (bytes: number, limit: number, backend: string): ProxyError =>
  new ProxyError(
    400,
    "invalid_request_error",
    `response_format schema is ${bytes} bytes; the ${backend} backend compiles strict schemas up to ~${limit} bytes. ` +
      `Reduce the schema (large anyOf unions are the usual cause), or omit response_format and validate client-side.`,
    { code: "schema_too_large_for_grammar" },
  );

// -------------------------------------------------------------------- mapping

/** Parse a `Retry-After` header, which may be seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, (date - Date.now()) / 1000);
  return null;
}

/**
 * Turn a non-2xx upstream response into the right ProxyError.
 *
 * The interesting judgement is 429: providers use it both for "you're going too
 * fast" (retry shortly) and "your plan's window is spent" (retry in hours). We
 * split on the advertised Retry-After, since a multi-minute wait is a quota
 * signal in every provider we've probed.
 */
export function mapUpstreamStatus(
  backend: string,
  status: number,
  retryAfterHeader: string | null | undefined,
  upstreamMessage: string,
): ProxyError {
  const retryAfter = parseRetryAfter(retryAfterHeader);
  const detail = upstreamMessage.trim().slice(0, 400);

  switch (status) {
    case 400:
      // Grammar-ceiling rejections are reported by providers as generic 400s.
      // Preserve the upstream text — it is what tells a caller their schema is
      // the problem rather than their prompt.
      return new ProxyError(400, "invalid_request_error", detail || `${backend} rejected the request`, {
        code: "upstream_invalid_request",
        upstreamMessage: detail,
      });
    case 401:
      return unauthorized(
        `${backend} credential rejected: ${detail || "unauthorized"}`,
        "upstream_unauthorized",
      );
    case 403:
      return new ProxyError(403, "permission_error", `${backend} denied the request: ${detail}`, {
        code: "upstream_forbidden",
      });
    case 402:
      return quotaExhausted(`${backend} reports insufficient quota: ${detail}`);
    case 404:
      return notFound(`${backend} has no such model or route: ${detail}`, "upstream_not_found");
    case 413:
      return payloadTooLarge(`${backend} rejected the request body as too large`);
    case 426:
      // Seen from Grok when a client-version header is missing or stale. This is
      // a proxy bug, not a caller bug, so do not hand the caller a 4xx.
      return upstream(
        `${backend} requires a newer client version — the proxy's client headers need updating: ${detail}`,
        "client_version_required",
      );
    case 429: {
      if (retryAfter != null && retryAfter > 300) {
        return quotaExhausted(
          `${backend} rate window exhausted; resets in ~${Math.round(retryAfter / 60)} min`,
          retryAfter,
        );
      }
      return rateLimited(`${backend} rate limited: ${detail || "slow down"}`, retryAfter ?? 10);
    }
    case 529:
      return overloaded(`${backend} is overloaded`, retryAfter ?? 5);
    default:
      if (status >= 500) return overloaded(`${backend} error ${status}: ${detail}`, retryAfter ?? 5);
      return upstream(`${backend} returned ${status}: ${detail}`);
  }
}

/** Normalise anything thrown inside a request into a ProxyError. */
export function toProxyError(error: unknown): ProxyError {
  if (error instanceof ProxyError) return error;
  if (error instanceof Error) {
    if (error.name === "AbortError") return timeout("request aborted");
    if (error.name === "TimeoutError") return timeout("request timed out");
    // An unexpected Error is a bug here, not something the caller did, and its
    // message is a JS runtime string — "Cannot read properties of undefined",
    // a stack-adjacent filesystem path. Returning it verbatim tells a client
    // nothing it can act on while handing it a little of our internals. The
    // original is still passed through for the log, which is where it belongs.
    return internal("internal proxy error", error);
  }
  return internal("internal error", error);
}
