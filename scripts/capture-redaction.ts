/**
 * Privacy boundary for CLI header captures.
 *
 * Captures are diagnostic evidence, not traffic archives: retain only
 * allowlisted identity/header values and replace every request-body primitive.
 */

const SAFE_HEADER_VALUES = new Set([
  "accept",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "anthropic-version",
  "content-encoding",
  "content-type",
  "http-referer",
  "openai-beta",
  "originator",
  "user-agent",
  "version",
  "x-app",
  "x-app-name",
  "x-app-ver",
  "x-authenticateresponse",
  "x-codex-beta-features",
  "x-grok-client-identifier",
  "x-grok-client-mode",
  "x-grok-client-surface",
  "x-grok-client-version",
  "x-grok-doom-loop-check",
  "x-openai-internal-codex-responses-lite",
  "x-source",
  "x-title",
  // Presence-only would still redact values; these shapes are non-secret enums.
  "x-stainless-arch",
  "x-stainless-lang",
  "x-stainless-os",
  "x-stainless-package-version",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
]);

export function redactCaptureHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    // Default-deny: unknown values can contain credentials, installation IDs,
    // absolute paths or transport nonces. Header names remain useful evidence.
    out[key] = SAFE_HEADER_VALUES.has(key.toLowerCase()) ? value : "[redacted]";
  });
  return out;
}

export function describeCapturedBody(text: string): unknown {
  if (!text) return null;
  try {
    return describeJson(JSON.parse(text) as unknown, 0);
  } catch {
    return `[non-json body len=${text.length}]`;
  }
}

function describeJson(value: unknown, depth: number): unknown {
  if (depth > 6) return "[depth]";
  if (typeof value === "string") return `[string len=${value.length}]`;
  if (typeof value === "number") return "[number]";
  if (typeof value === "boolean") return "[boolean]";
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((item) => describeJson(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = /token|secret|password|authorization|api.?key|metadata|path|cwd/i.test(key)
        ? "[redacted]"
        : describeJson(item, depth + 1);
    }
    return out;
  }
  return value;
}
