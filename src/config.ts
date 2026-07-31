/**
 * Runtime configuration. Env vars, with CLI flags layered over them.
 */

import { knownModelIds, resolveModel } from "./catalog/models.ts";
import type { PricingMode } from "./catalog/pricing.ts";

export interface ProxyConfig {
  host: string;
  port: number;
  /** When set, completion routes require `Authorization: Bearer <token>`. */
  token: string | null;
  pricingMode: PricingMode;
  maxBodyBytes: number;
  maxConcurrency: number;
  /** Raise max_tokens to leave room for reasoning on models that share the budget. */
  reasoningBudgetGuard: boolean;
  /**
   * Serve models absent from the local catalogue metered through OpenRouter.
   * Off makes this a strictly subscription-only proxy that rejects anything else.
   */
  meteredFallback: boolean;
  /**
   * Model used when the client sends none. It is also the target for an
   * explicitly unknown model only when `substituteUnknownModels` is enabled.
   */
  defaultModel: string;
  /** Opt-in compatibility mode for replacing an explicitly unknown model. */
  substituteUnknownModels: boolean;
  logLevel: "silent" | "error" | "info" | "debug";
  /** Optional owner-only JSONL log in addition to stdout/stderr. */
  logFile: string | null;
  /** Rotate the JSONL log before it grows beyond this size. */
  logMaxBytes: number;
  /** Number of rotated JSONL files to retain, excluding the active file. */
  logKeepFiles: number;
  /**
   * Opt-in best-effort CLI-like header emulation. Required protocol headers
   * still go out when false — without them several subscription endpoints
   * reject the request.
   */
  mask: boolean;
}

const DEFAULTS = {
  host: "127.0.0.1",
  port: 8788,
  // 32 MiB. Most models here declare vision, and base64 inflates by ~33%%, so
  // a 2 MiB cap rejected a single ordinary photo with a 413 before the
  // request ever reached a backend. SUBLET_MAX_BODY_BYTES lowers it again.
  maxBodyBytes: 32 * 1024 * 1024,
  maxConcurrency: 4,
  logMaxBytes: 10 * 1024 * 1024,
  logKeepFiles: 3,
} as const;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  const pricingEnv = process.env["SUBLET_PRICING"];
  const logFile = process.env["SUBLET_LOG_FILE"];
  const config: ProxyConfig = {
    host: process.env["SUBLET_HOST"] ?? DEFAULTS.host,
    port: envInt("SUBLET_PORT", DEFAULTS.port),
    token: process.env["SUBLET_TOKEN"] ?? null,
    pricingMode: pricingEnv === "zero" ? "zero" : "list",
    maxBodyBytes: envInt("SUBLET_MAX_BODY_BYTES", DEFAULTS.maxBodyBytes),
    maxConcurrency: envInt("SUBLET_MAX_CONCURRENCY", DEFAULTS.maxConcurrency),
    reasoningBudgetGuard: process.env["SUBLET_REASONING_BUDGET_GUARD"] !== "0",
    meteredFallback: process.env["SUBLET_METERED_FALLBACK"] !== "0",
    defaultModel: process.env["SUBLET_DEFAULT_MODEL"] ?? "anthropic/claude-haiku-4.5",
    substituteUnknownModels: process.env["SUBLET_MODEL_SUBSTITUTION"] === "1",
    logLevel: (process.env["SUBLET_LOG"] as ProxyConfig["logLevel"]) ?? "info",
    logFile: logFile && logFile.trim() ? logFile : null,
    logMaxBytes: envInt("SUBLET_LOG_MAX_BYTES", DEFAULTS.logMaxBytes),
    logKeepFiles: envInt("SUBLET_LOG_KEEP", DEFAULTS.logKeepFiles),
    // Optional header emulation is opt-in. Required protocol headers remain
    // independent of this flag (see backends/mask.ts).
    mask: parseMaskEnv(process.env["SUBLET_MASK"]),
    ...overrides,
  };
  return config;
}

/** `1`/`true`/`on`/`yes` → true; `0`/`false`/`off`/`no` → false; unset → false. */
function parseMaskEnv(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === "") return false;
  const value = raw.trim().toLowerCase();
  if (value === "0" || value === "false" || value === "off" || value === "no") return false;
  if (value === "1" || value === "true" || value === "on" || value === "yes") return true;
  throw new Error(
    `SUBLET_MASK="${raw}" is invalid; use 1/0, true/false, on/off or yes/no.`,
  );
}

/**
 * Refuse to listen on a non-loopback address without a client token.
 *
 * The process holds live subscription credentials. Binding it to 0.0.0.0 with
 * no auth would let anything on the network spend the user's plan, so this is a
 * hard failure at startup rather than a warning nobody reads.
 */
/**
 * A default model that cannot be resolved is a boot-time mistake, not a
 * request-time one. Left unchecked, a typo in SUBLET_DEFAULT_MODEL surfaces
 * only on the first request that needed the fallback — by which point the
 * caller sees a 400 about a model it never asked for.
 *
 * An empty value is deliberate and means "do not substitute, 400 instead".
 */
export function assertDefaultModel(config: ProxyConfig): void {
  if (!config.defaultModel) return;
  if (resolveModel(config.defaultModel)) return;
  throw new Error(
    `SUBLET_DEFAULT_MODEL="${config.defaultModel}" is not a known model. ` +
      `Use one of: ${knownModelIds().join(", ")} — or set it empty to require ` +
      `every request to supply a model.`,
  );
}

export function assertBindSafety(config: ProxyConfig): void {
  const loopback = config.host === "127.0.0.1" || config.host === "::1" || config.host === "localhost";
  if (!loopback && !config.token) {
    throw new Error(
      `refusing to bind ${config.host} without a client token.\n` +
        `This process holds live subscription credentials; an unauthenticated non-loopback bind\n` +
        `would let anyone on the network spend your plan.\n` +
        `Set SUBLET_TOKEN=<secret> (or pass --token) to bind a public interface.`,
    );
  }
}
