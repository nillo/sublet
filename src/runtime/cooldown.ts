/**
 * Persisted rate-limit / quota cooldowns.
 *
 * A subscription's 5-hour or weekly window can be hours from resetting. Holding
 * that state only in memory means a restart — a crash, a deploy, a laptop
 * sleep — throws it away and the next request walks straight back into the
 * limit. Worse, some providers extend a window on repeated violation, so
 * forgetting is not merely wasteful.
 *
 * So a cooldown is written to disk and honoured across restarts, and a request
 * inside one fails locally with the remaining time rather than burning a round
 * trip to be told the same thing.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendId } from "../backends/types.ts";
import { ProxyError, quotaExhausted, rateLimited } from "../errors.ts";

const STORE_DIR = join(homedir(), ".config", "sublet");
const STORE_PATH = join(STORE_DIR, "cooldown.json");

export interface Cooldown {
  /** Epoch ms when the backend may be tried again. */
  until: number;
  /** `rate_limit` recovers in minutes; `quota` is a spent plan window. */
  kind: "rate_limit" | "quota";
  reason: string;
  recordedAt: number;
}

type Store = Partial<Record<BackendId, Cooldown>>;

/**
 * In-memory mirror so the hot path does not read the file on every request.
 * The file is the durable record; this is the cache.
 */
let cache: Store | null = null;

function read(): Store {
  if (cache) return cache;
  try {
    cache = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
  } catch {
    cache = {};
  }
  return cache;
}

function write(store: Store): void {
  cache = store;
  try {
    mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 });
    const temp = `${STORE_PATH}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(store, null, 2), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, STORE_PATH);
  } catch {
    // A cooldown that cannot be persisted still works in memory for this
    // process; failing the request over it would be worse than forgetting.
  }
}

/** Remaining cooldown for a backend, or null when it is clear. */
export function activeCooldown(backend: BackendId): Cooldown | null {
  const entry = read()[backend];
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    clearCooldown(backend);
    return null;
  }
  return entry;
}

export function recordCooldown(
  backend: BackendId,
  kind: Cooldown["kind"],
  seconds: number,
  reason: string,
): void {
  const store = read();
  const until = Date.now() + Math.max(1, seconds) * 1000;
  const existing = store[backend];
  // Never shorten an existing cooldown: a provider that answers 429 during a
  // long quota window would otherwise keep resetting a multi-hour wait down to
  // its own short retry hint.
  if (existing && existing.until > until) return;
  write({ ...store, [backend]: { until, kind, reason, recordedAt: Date.now() } });
}

export function clearCooldown(backend: BackendId): void {
  const store = read();
  if (!store[backend]) return;
  const next = { ...store };
  delete next[backend];
  write(next);
}

/**
 * Throw if the backend is cooling down.
 *
 * Preserves the original distinction: a short rate limit stays a retryable 429,
 * an exhausted plan window stays a 402 so clients stop rather than spin.
 */
export function assertNotCoolingDown(backend: BackendId, label: string): void {
  const cooldown = activeCooldown(backend);
  if (!cooldown) return;
  const seconds = Math.ceil((cooldown.until - Date.now()) / 1000);
  const when = seconds > 120 ? `${Math.ceil(seconds / 60)} min` : `${seconds}s`;
  const message =
    `${label} is cooling down for another ${when} (${cooldown.reason}). ` +
    `Recorded at ${new Date(cooldown.recordedAt).toISOString()}.`;
  throw cooldown.kind === "quota" ? quotaExhausted(message, seconds) : rateLimited(message, seconds);
}

/** Record a cooldown from an upstream failure, when the error warrants one. */
export function noteFailure(backend: BackendId, error: ProxyError): void {
  if (error.status === 429 && error.retryAfterSeconds != null) {
    recordCooldown(backend, "rate_limit", error.retryAfterSeconds, error.code);
  } else if (error.status === 402) {
    // A plan window with no advertised reset. An hour is a deliberate
    // compromise: long enough to stop a hot retry loop, short enough that a
    // window which resets sooner is not locked out for its whole duration.
    recordCooldown(backend, "quota", error.retryAfterSeconds ?? 3600, error.code);
  }
}

/** For `doctor` and tests. */
export function allCooldowns(): Array<{ backend: BackendId } & Cooldown> {
  const store = read();
  const out: Array<{ backend: BackendId } & Cooldown> = [];
  for (const [backend, entry] of Object.entries(store)) {
    if (entry && Date.now() < entry.until) out.push({ backend: backend as BackendId, ...entry });
  }
  return out;
}

/** Test seam. */
export function resetCooldownCache(): void {
  cache = null;
}
