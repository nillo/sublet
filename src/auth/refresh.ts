/**
 * OAuth refresh, into a proxy-owned store.
 *
 * The rule from `store.ts` still holds: we never write a CLI's own credential
 * file. Refresh tokens rotate on use, so writing back would race the real CLI
 * and can log the user out of their own tooling. Instead we keep refreshed
 * tokens in `~/.config/sublet/credentials.json` (0600), seeded from the CLI
 * file and re-seeded automatically if our copy is ever rejected.
 *
 * Endpoints were discovered, not assumed:
 *   grok  — https://auth.x.ai/.well-known/openid-configuration
 *           -> token_endpoint https://auth.x.ai/oauth2/token, refresh_token grant
 *   codex — https://auth.openai.com/oauth/token, client app_EMoamEEZ73f0CkXaXp7hrann
 *           (both extracted from the installed CLI binaries)
 */

import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BackendId } from "../backends/types.ts";
import { overloaded, unauthorized } from "../errors.ts";

const STORE_DIR = join(homedir(), ".config", "sublet");
const STORE_PATH = join(STORE_DIR, "credentials.json");

/** Refresh this far ahead of expiry so an in-flight request can't straddle it. */
const REFRESH_MARGIN_MS = 5 * 60_000;

export interface StoredCredential {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Extra headers this credential needs (e.g. Codex's account id). */
  headers?: Record<string, string>;
  refreshedAt: number;
}

type Store = Partial<Record<BackendId, StoredCredential>>;

function readStore(): Store {
  try {
    return JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
  } catch {
    return {};
  }
}

/**
 * Atomic, owner-only write.
 *
 * Temp-file + rename so a crash mid-write cannot leave a truncated credential
 * file, and 0600 because this holds live refresh tokens.
 */
function writeStore(store: Store): void {
  mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 });
  const temp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(store, null, 2), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, STORE_PATH);
  try { chmodSync(dirname(STORE_PATH), 0o700); } catch { /* best effort */ }
}

export function readStored(backend: BackendId): StoredCredential | null {
  return readStore()[backend] ?? null;
}

interface LockOwner {
  id: string;
  pid: number;
  acquiredAt: number;
}

interface LockOptions {
  timeoutMs: number;
  staleMs: number;
}

const STORE_LOCK: LockOptions = { timeoutMs: 5_000, staleMs: 120_000 };
const REFRESH_LOCK: LockOptions = { timeoutMs: 40_000, staleMs: 120_000 };

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockOwner>;
    return typeof parsed.id === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.acquiredAt === "number"
      ? parsed as LockOwner
      : null;
  } catch {
    return null;
  }
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function breakAbandonedLock(lockPath: string, staleMs: number): void {
  try {
    const owner = readLockOwner(lockPath);
    const observedMtime = statSync(lockPath).mtimeMs;
    const age = owner
      ? Date.now() - owner.acquiredAt
      : Date.now() - observedMtime;
    if ((owner && !pidIsAlive(owner.pid)) || age > staleMs) {
      // A second waiter may have removed the abandoned lock and a new owner may
      // already hold the same path. Re-check identity before unlinking so stale
      // cleanup cannot steal a healthy process's lock.
      const current = readLockOwner(lockPath);
      const sameOwner = owner
        ? current?.id === owner.id
        : current === null && statSync(lockPath).mtimeMs === observedMtime;
      if (sameOwner) rmSync(lockPath, { force: true });
    }
  } catch {
    // Another process may have released it between inspection and removal.
  }
}

function tryAcquireLock(lockPath: string): LockOwner | null {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner: LockOwner = { id: randomUUID(), pid: process.pid, acquiredAt: Date.now() };
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch {
    return null;
  }
  try {
    writeFileSync(fd, JSON.stringify(owner), "utf8");
  } finally {
    closeSync(fd);
  }
  return owner;
}

function releaseLock(lockPath: string, owner: LockOwner): void {
  try {
    if (readLockOwner(lockPath)?.id === owner.id) rmSync(lockPath, { force: true });
  } catch {
    // Best effort. A dead-owner/stale timeout will recover an orphan.
  }
}

function acquireLockSync(lockPath: string, options: LockOptions): LockOwner {
  const deadline = Date.now() + options.timeoutMs;
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  let delay = 10;
  while (Date.now() < deadline) {
    const owner = tryAcquireLock(lockPath);
    if (owner) return owner;
    breakAbandonedLock(lockPath, options.staleMs);
    Atomics.wait(waitCell, 0, 0, delay);
    delay = Math.min(delay * 2, 100);
  }
  throw overloaded("credential store is busy; retry shortly");
}

async function acquireLock(lockPath: string, options: LockOptions): Promise<LockOwner> {
  const deadline = Date.now() + options.timeoutMs;
  let delay = 50;
  while (Date.now() < deadline) {
    const owner = tryAcquireLock(lockPath);
    if (owner) return owner;
    breakAbandonedLock(lockPath, options.staleMs);
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(delay / 4)));
    await Bun.sleep(delay + jitter);
    delay = Math.min(delay * 2, 500);
  }
  throw overloaded("credential refresh is busy; retry shortly");
}

/**
 * Read-modify-write the shared store under a short, strict exclusive lock.
 *
 * A write is never allowed to proceed without owning the lock: silently losing
 * a rotated refresh token is worse than a retryable 503.
 */
function withStoreLock(mutate: (store: Store) => void): void {
  const lockPath = `${STORE_PATH}.lock`;
  const owner = acquireLockSync(lockPath, STORE_LOCK);
  try {
    const store = readStore();
    mutate(store);
    writeStore(store);
  } finally {
    releaseLock(lockPath, owner);
  }
}

export function writeStored(backend: BackendId, credential: StoredCredential): void {
  withStoreLock((store) => { store[backend] = credential; });
}

export function clearStored(backend: BackendId): void {
  withStoreLock((store) => { delete store[backend]; });
}

export interface RefreshLockOptions {
  /** Test seam; production always uses the owner-only Sublet store directory. */
  directory?: string;
  timeoutMs?: number;
  staleMs?: number;
}

/**
 * Serialize a complete token exchange per backend across Sublet processes.
 *
 * Different providers deliberately use different lock files, so a slow auth
 * server cannot block unrelated providers.
 */
export async function withBackendRefreshLock<T>(
  backend: BackendId,
  operation: () => Promise<T>,
  options: RefreshLockOptions = {},
): Promise<T> {
  const directory = options.directory ?? STORE_DIR;
  const lockPath = join(directory, `credentials.${backend}.refresh.lock`);
  const owner = await acquireLock(lockPath, {
    timeoutMs: options.timeoutMs ?? REFRESH_LOCK.timeoutMs,
    staleMs: options.staleMs ?? REFRESH_LOCK.staleMs,
  });
  try {
    return await operation();
  } finally {
    releaseLock(lockPath, owner);
  }
}

// -------------------------------------------------------------- refreshers

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  // The OIDC spec says `error` is a string, and auth.x.ai obeys. OpenAI's
  // endpoint returns an object instead, so this cannot be typed as a string
  // without the failure text collapsing to "[object Object]" at the one moment
  // an operator needs to read it.
  error?: string | Record<string, unknown>;
  error_description?: string;
}

/** Render a token-endpoint failure as something an operator can act on. */
export function describeTokenError(json: TokenResponse, rawBody: string): string {
  const err = json.error;
  if (err !== null && typeof err === "object") {
    const parts = ["message", "type", "code"]
      .map((k) => err[k])
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (parts.length > 0) return parts.join(" · ");
    return JSON.stringify(err).slice(0, 120);
  }
  if (json.error_description) return json.error_description;
  if (typeof err === "string" && err.length > 0) return err;
  return rawBody.slice(0, 120);
}

/**
 * The two providers disagree on encoding, verified live:
 *   auth.x.ai/oauth2/token      -> application/x-www-form-urlencoded (OIDC standard)
 *   auth.openai.com/oauth/token -> application/json
 * Sending the wrong one is a 400 that reads like a bad token, so the encoding is
 * part of each provider's config rather than a shared assumption.
 */
type Encoding = "form" | "json";

async function postToken(
  url: string,
  form: Record<string, string>,
  label: string,
  encoding: Encoding,
): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(url, {
      // This endpoint never legitimately redirects; following one could
      // only carry a live credential somewhere unintended.
      redirect: "error",
      method: "POST",
      headers: {
        "content-type": encoding === "json" ? "application/json" : "application/x-www-form-urlencoded",
      },
      body: encoding === "json" ? JSON.stringify(form) : new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    // A network blip is not a dead credential. Reporting 401 here would make a
    // client clear its key and stop; 503 tells it to retry.
    throw overloaded(`${label} token refresh could not reach the auth server: ${String(error).slice(0, 80)}`);
  }
  const text = await response.text();
  let json: TokenResponse;
  try {
    json = JSON.parse(text) as TokenResponse;
  } catch {
    throw overloaded(`${label} token endpoint returned a non-JSON response (HTTP ${response.status})`);
  }
  if (!response.ok || !json.access_token) {
    const detail = describeTokenError(json, text);
    if (response.status >= 500) throw overloaded(`${label} token endpoint error: ${detail}`);
    // 4xx from the token endpoint means the refresh token is genuinely dead.
    throw unauthorized(`${label} refresh token rejected: ${detail}`, "refresh_rejected");
  }
  return json;
}

export interface RefreshSeed {
  refreshToken: string;
  headers?: Record<string, string>;
  /** Client id, when the provider requires one on the refresh grant. */
  clientId?: string;
}

async function refreshGrok(seed: RefreshSeed): Promise<StoredCredential> {
  const form: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: seed.refreshToken,
  };
  if (seed.clientId) form["client_id"] = seed.clientId;
  const token = await postToken("https://auth.x.ai/oauth2/token", form, "Grok", "form");
  return {
    accessToken: token.access_token!,
    // Rotating providers issue a new refresh token; keep the old one if not.
    refreshToken: token.refresh_token ?? seed.refreshToken,
    expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
    ...(seed.headers ? { headers: seed.headers } : {}),
    refreshedAt: Date.now(),
  };
}

async function refreshCodex(seed: RefreshSeed): Promise<StoredCredential> {
  const token = await postToken(
    "https://auth.openai.com/oauth/token",
    {
      grant_type: "refresh_token",
      refresh_token: seed.refreshToken,
      client_id: seed.clientId ?? "app_EMoamEEZ73f0CkXaXp7hrann",
    },
    "Codex",
    "json", // verified: a form-encoded body is rejected here
  );
  return {
    accessToken: token.access_token!,
    refreshToken: token.refresh_token ?? seed.refreshToken,
    expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
    ...(seed.headers ? { headers: seed.headers } : {}),
    refreshedAt: Date.now(),
  };
}

const REFRESHERS: Partial<Record<BackendId, (seed: RefreshSeed) => Promise<StoredCredential>>> = {
  grok: refreshGrok,
  codex: refreshCodex,
};

export function canRefresh(backend: BackendId): boolean {
  return REFRESHERS[backend] !== undefined;
}

// ------------------------------------------------------------ single flight

/**
 * One in-flight refresh per backend.
 *
 * Without this, N concurrent requests hitting an expired token all refresh at
 * once — and against a rotating provider the last write wins while the others
 * hold tokens that were just invalidated.
 */
const inFlight = new Map<BackendId, Promise<StoredCredential>>();

export function needsRefresh(expiresAt: number | null): boolean {
  if (expiresAt == null) return false;
  return Date.now() >= expiresAt - REFRESH_MARGIN_MS;
}

/** Testable core: the process-local single-flight wrapper lives below. */
export async function refreshCredentialWith(
  backend: BackendId,
  seed: RefreshSeed,
  refresher: (seed: RefreshSeed) => Promise<StoredCredential>,
  lockOptions: RefreshLockOptions = {},
): Promise<StoredCredential> {
  const snapshot = readStored(backend);
  return withBackendRefreshLock(backend, async () => {
    // Another process may have completed the same rotating exchange while we
    // waited. Re-read only after owning the lock and reuse its result. The
    // second condition also covers a process that started just after the first
    // one released: a fresh stored rotation beats the older seed it was given.
    const current = readStored(backend);
    const changedWhileWaiting = current &&
      JSON.stringify(current) !== JSON.stringify(snapshot);
    const newerThanSeed = current &&
      current.refreshToken !== seed.refreshToken &&
      !needsRefresh(current.expiresAt);
    if (current && (changedWhileWaiting || newerThanSeed)) return current;

    const credential = await refresher(seed);
    writeStored(backend, credential);
    return credential;
  }, lockOptions);
}

export async function refreshCredential(
  backend: BackendId,
  seed: RefreshSeed,
): Promise<StoredCredential> {
  const existing = inFlight.get(backend);
  if (existing) return existing;

  const refresher = REFRESHERS[backend];
  if (!refresher) throw unauthorized(`${backend} has no refresh flow`, "refresh_unsupported");

  const promise = (async () => {
    try {
      return await refreshCredentialWith(backend, seed, refresher);
    } finally {
      inFlight.delete(backend);
    }
  })();
  inFlight.set(backend, promise);
  return promise;
}

/** Test seam. */
export function resetRefreshState(): void {
  inFlight.clear();
}

/**
 * Is this refresh token still usable?
 *
 * `doctor` needs to distinguish "access token expires soon but we can renew"
 * from "expires soon and renewal is dead, go re-login" — the second is the one
 * that silently breaks a long run. Verified against both providers: an invalid
 * or revoked token answers 400 `invalid_grant`.
 *
 * This performs a real refresh, so it *consumes* the token wherever the
 * provider rotates — and both of ours do, contrary to what this comment used to
 * claim. Measured, from the endpoints themselves:
 *
 *   codex  "Your refresh token has already been used to generate a new access token."
 *   grok   "Refresh token has been revoked"
 *
 * Believing reuse was allowed is what made this function destructive: it
 * rotated the credential and dropped the replacement, so each `doctor` run
 * burned the very thing it reported on and the next one found it dead. The
 * result must therefore be persisted exactly as the request path persists it.
 * It is still not called on the request path.
 */
export async function probeRefreshToken(
  backend: BackendId,
  seed: RefreshSeed,
): Promise<{ ok: boolean; detail: string }> {
  if (!REFRESHERS[backend]) return { ok: false, detail: "no refresh flow for this backend" };
  try {
    const credential = await refreshCredential(backend, seed);
    const hours = Math.round((credential.expiresAt - Date.now()) / 3_600_000);
    return { ok: true, detail: `refresh works (new token valid ~${hours}h)` };
  } catch (error) {
    return { ok: false, detail: (error as Error).message.slice(0, 110) };
  }
}
