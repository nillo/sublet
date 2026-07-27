/**
 * Credential discovery.
 *
 * Every backend's credential already exists on disk, written by its own CLI.
 * We read those files and never write them. That is a hard rule, for two
 * reasons: `~/.claude/.credentials.json` also holds unrelated `mcpOAuth`
 * entries that a careless rewrite would destroy, and refresh-token rotation
 * racing against the real CLI is a good way to log the user out of their own
 * tooling.
 *
 * When the proxy eventually needs to refresh a token it will do so into its own
 * store (`~/.config/sublet/credentials.json`), seeded from — but never
 * written back to — the CLI's file.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendId } from "../backends/types.ts";
import { canRefresh, clearStored, needsRefresh, readStored, refreshCredential, writeStored, type RefreshSeed } from "./refresh.ts";
import { ProxyError } from "../errors.ts";

export interface Credential {
  backend: BackendId;
  token: string;
  /** Present when this credential can be renewed without a re-login. */
  refresh?: RefreshSeed;
  /** Extra headers this credential requires (e.g. Codex's account id). */
  headers: Record<string, string>;
  /** Epoch ms, when known. Used by `doctor` to warn before expiry. */
  expiresAt: number | null;
  /** Human-readable provenance, safe to print. Never contains the secret. */
  source: string;
}

export class CredentialError extends Error {
  constructor(readonly backend: BackendId, message: string, readonly remedy: string) {
    super(message);
    this.name = "CredentialError";
  }
}

const home = homedir();
/** Render a path with $HOME collapsed, so logs stay portable and less noisy. */
const tilde = (p: string): string => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);

/** Read a numeric claim from a JWT payload. Returns null for anything unparseable. */
function jwtClaim(token: string, claim: "exp" | "iat"): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const value = payload[claim];
    return typeof value === "number" ? value * 1000 : null;
  } catch {
    return null;
  }
}

const jwtExpiry = (token: string): number | null => jwtClaim(token, "exp");

function readJson<T>(path: string): T | null {
  try {
    if (!statSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- claude

/**
 * Prefers the long-lived `claude setup-token` output when present: it does not
 * expire on the hour, so a long benchmark run cannot die mid-way on a refresh
 * we deliberately do not perform.
 */
function claudeCredential(): Credential {
  const envToken = process.env["SUBLET_CLAUDE_TOKEN"];
  if (envToken) {
    return { backend: "claude-max", token: envToken, headers: {}, expiresAt: null, source: "env:SUBLET_CLAUDE_TOKEN" };
  }

  const setupTokenPath = join(home, ".claude", ".headless-setup-token");
  try {
    const raw = readFileSync(setupTokenPath, "utf8").trim();
    if (raw.startsWith("sk-ant-oat")) {
      return { backend: "claude-max", token: raw, headers: {}, expiresAt: null, source: tilde(setupTokenPath) };
    }
  } catch { /* fall through to the OAuth credential */ }

  const credentialsPath = join(home, ".claude", ".credentials.json");
  const parsed = readJson<{ claudeAiOauth?: { accessToken?: string; expiresAt?: number } }>(credentialsPath);
  const token = parsed?.claudeAiOauth?.accessToken;
  if (!token) {
    throw new CredentialError(
      "claude-max",
      `no Claude credential found (looked at ${tilde(setupTokenPath)} and ${tilde(credentialsPath)})`,
      "run `claude setup-token > ~/.claude/.headless-setup-token && chmod 600 ~/.claude/.headless-setup-token`",
    );
  }
  return {
    backend: "claude-max",
    token,
    headers: {},
    expiresAt: parsed?.claudeAiOauth?.expiresAt ?? null,
    source: tilde(credentialsPath),
  };
}

// ---------------------------------------------------------------------- z.ai

/** z.ai's key is stored by OpenCode, which is how it is normally logged in. */
function zaiCredential(): Credential {
  const envKey = process.env["ZAI_API_KEY"] ?? process.env["ZHIPU_API_KEY"];
  if (envKey) {
    return { backend: "zai", token: envKey, headers: {}, expiresAt: null, source: "env:ZAI_API_KEY" };
  }
  const candidates = [
    join(home, ".local", "share", "opencode", "auth.json"),
    join(home, ".config", "opencode", "auth.json"),
  ];
  for (const path of candidates) {
    const auth = readJson<Record<string, { type?: string; key?: string }>>(path);
    if (!auth) continue;
    for (const name of ["zai-coding-plan", "zai"]) {
      const key = auth[name]?.key;
      if (typeof key === "string" && key.length > 8) {
        return { backend: "zai", token: key, headers: {}, expiresAt: null, source: `${tilde(path)} → ${name}` };
      }
    }
  }
  throw new CredentialError(
    "zai",
    `no z.ai key found (looked at ${candidates.map(tilde).join(", ")} and $ZAI_API_KEY)`,
    "run `opencode auth login` and pick the z.ai coding plan, or export ZAI_API_KEY",
  );
}

// ---------------------------------------------------------------------- grok

/**
 * `~/.grok/auth.json` is keyed by "<issuer>::<client-id>", so pick the entry
 * with the furthest-out expiry rather than assuming a single one.
 */
function grokCredential(): Credential {
  const envKey = process.env["XAI_API_KEY"];
  if (envKey) {
    return { backend: "grok", token: envKey, headers: {}, expiresAt: null, source: "env:XAI_API_KEY" };
  }
  const path = join(home, ".grok", "auth.json");
  const auth = readJson<Record<string, {
    key?: string; expires_at?: string; auth_mode?: string;
    refresh_token?: string; oidc_client_id?: string;
  }>>(path);
  if (auth) {
    let best: {
      token: string; expiresAt: number | null; key: string;
      refreshToken?: string; clientId?: string;
    } | null = null;
    for (const [entryKey, entry] of Object.entries(auth)) {
      if (typeof entry?.key !== "string") continue;
      const expiresAt = entry.expires_at ? Date.parse(entry.expires_at) : null;
      const usable = Number.isFinite(expiresAt) ? expiresAt : null;
      // Pick the furthest-out expiry, treating an unparseable one as the
      // earliest rather than as unbeatable. The previous condition required
      // *both* expiries to be present, so the first entry with no usable expiry
      // became `best` and no later entry could ever replace it — leaving the
      // selection dependent on object key order after a re-login adds a second.
      const better = best == null ||
        (usable != null && (best.expiresAt == null || usable > best.expiresAt));
      if (better) {
        best = {
          token: entry.key, expiresAt: usable, key: entryKey,
          ...(entry.refresh_token ? { refreshToken: entry.refresh_token } : {}),
          ...(entry.oidc_client_id ? { clientId: entry.oidc_client_id } : {}),
        };
      }
    }
    if (best) {
      return {
        backend: "grok",
        token: best.token,
        headers: {},
        expiresAt: best.expiresAt,
        source: `${tilde(path)} → ${best.key.split("::")[0]}`,
        ...(best.refreshToken
          ? { refresh: { refreshToken: best.refreshToken, ...(best.clientId ? { clientId: best.clientId } : {}) } }
          : {}),
      };
    }
  }
  throw new CredentialError(
    "grok",
    `no Grok credential found in ${tilde(path)}`,
    "run `grok login --device-auth`, or export XAI_API_KEY",
  );
}

// --------------------------------------------------------------------- codex

/** Codex needs the account id alongside the bearer token, as a header. */
function codexCredential(): Credential {
  const path = join(home, ".codex", "auth.json");
  const auth = readJson<{
    auth_mode?: string;
    OPENAI_API_KEY?: string | null;
    tokens?: { access_token?: string; account_id?: string; refresh_token?: string };
  }>(path);

  /** Read `exp` out of a JWT without verifying it — we only need the deadline. */

  const token = auth?.tokens?.access_token;
  const accountId = auth?.tokens?.account_id;
  const refreshToken = auth?.tokens?.refresh_token;
  if (token && accountId) {
    const headers = { "chatgpt-account-id": accountId };
    return {
      backend: "codex",
      token,
      headers,
      // auth.json records no expiry. The access token is a JWT, so read `exp`
      // from it rather than guessing — that is what makes proactive refresh
      // possible instead of waiting for a 401.
      expiresAt: jwtExpiry(token),
      source: `${tilde(path)} → tokens.access_token`,
      ...(refreshToken ? { refresh: { refreshToken, headers } } : {}),
    };
  }
  throw new CredentialError(
    "codex",
    `no ChatGPT subscription tokens in ${tilde(path)}`,
    "run `codex login` and sign in with your ChatGPT account",
  );
}

// ---------------------------------------------------------------- openrouter

function openrouterCredential(): Credential {
  const key = process.env["OPENROUTER_API_KEY"];
  if (!key) {
    throw new CredentialError(
      "openrouter",
      "OPENROUTER_API_KEY is not set",
      "export OPENROUTER_API_KEY=sk-or-v1-… (only needed for the metered passthrough backend)",
    );
  }
  return { backend: "openrouter", token: key, headers: {}, expiresAt: null, source: "env:OPENROUTER_API_KEY" };
}

// ------------------------------------------------------------------ registry

const LOADERS: Record<BackendId, () => Credential> = {
  "claude-max": claudeCredential,
  zai: zaiCredential,
  grok: grokCredential,
  codex: codexCredential,
  openrouter: openrouterCredential,
};

/**
 * Credentials are resolved lazily and cached for the process lifetime.
 *
 * Lazily, because a user with only two of the four subscriptions should be able
 * to start the proxy and use those two — a missing Grok login must not stop the
 * server booting. Backends that cannot resolve a credential are simply absent
 * from `/v1/models`.
 */
const cache = new Map<BackendId, Credential | CredentialError>();

/** How long a credential failure is remembered before the files are re-read. */
const FAILURE_CACHE_MS = 5_000;

export function getCredential(backend: BackendId): Credential {
  const cached = cache.get(backend);
  if (cached instanceof CredentialError) throw cached;
  if (cached) return cached;

  try {
    const credential = LOADERS[backend]();
    // A previously-refreshed token in our own store beats the CLI's copy, which
    // may be older — but only while it is still valid.
    const stored = readStored(backend);
    // A re-login supersedes whatever we stored, so the proxy must not keep
    // serving the old token — that makes `grok login` look like it did nothing.
    //
    // The test is *when each was issued*, not when they expire. Expiry is not a
    // proxy for recency: both credentials carry a ~6h window, so a refresh at
    // 20:00 expires at 02:00 while a login at 20:23 expires at 02:23. The
    // refresh is newer and the login expires later, and an expiry comparison
    // therefore discards exactly the credential it should keep — measured, and
    // it took the grok backend down.
    //
    // The access token is a JWT, so `iat` says when the CLI obtained it, and
    // `refreshedAt` says when we obtained ours. Without an `iat` we cannot tell,
    // and prefer what we have: a stale store entry surfaces as one recoverable
    // 401, while discarding a good refreshed token breaks every call.
    const cliIssuedAt = jwtClaim(credential.token, "iat");
    if (stored && cliIssuedAt != null && cliIssuedAt > (stored.refreshedAt ?? 0)) {
      clearStored(backend);
      cache.set(backend, credential);
      return credential;
    }
    const merged = stored && !needsRefresh(stored.expiresAt)
      ? {
          ...credential,
          token: stored.accessToken,
          expiresAt: stored.expiresAt,
          headers: stored.headers ?? credential.headers,
          source: `${credential.source} (refreshed)`,
          ...(credential.refresh
            ? { refresh: { ...credential.refresh, refreshToken: stored.refreshToken } }
            : {}),
        }
      : credential;
    cache.set(backend, merged);
    return merged;
  } catch (error) {
    const failure = error instanceof CredentialError
      ? error
      : new CredentialError(backend, String(error), "check the credential file permissions");
    // A failure is remembered only briefly. Caching it for the process lifetime
    // meant that logging in to a CLI had no effect until the proxy was
    // restarted — the very situation where a user has most reason to expect it
    // to start working, and no way to tell why it did not. A few seconds is
    // enough to stop a missing credential re-reading the disk on every request.
    cache.set(backend, failure);
    setTimeout(() => {
      if (cache.get(backend) === failure) cache.delete(backend);
    }, FAILURE_CACHE_MS).unref?.();
    throw failure;
  }
}

/**
 * Credential for an outbound request, refreshed if it is at or near expiry.
 *
 * Backends call this rather than `getCredential` so a long-running proxy does
 * not start failing when a short-lived token lapses — Grok's is ~6 hours.
 */
/**
 * Refresh, and re-seed from the vendor CLI once if our own copy is rejected.
 *
 * Our stored refresh token can go stale without being dead. Both providers here
 * rotate on use, and the vendor's own CLI keeps running alongside this proxy —
 * so whenever the CLI refreshes first, the token we hold becomes one generation
 * behind and the endpoint answers "this refresh token has already been used".
 * Treating that as a dead credential would take the backend down until a human
 * re-ran `codex login`, for a credential that is in fact perfectly alive.
 *
 * So on rejection we re-read the CLI's file — read-only, as always; this proxy
 * never writes a vendor's credential file — and retry once with its token. Only
 * when that is refused too is the credential genuinely gone, and only then does
 * a 401 reach the caller.
 */
async function refreshOrReseed(
  backend: BackendId,
  credential: Credential,
  seed: RefreshSeed,
): Promise<Awaited<ReturnType<typeof refreshCredential>>> {
  try {
    return await refreshCredential(backend, seed);
  } catch (error) {
    const rejected = error instanceof ProxyError && error.code === "refresh_rejected";
    if (!rejected) throw error;

    let cliToken: string | undefined;
    try {
      cliToken = LOADERS[backend]().refresh?.refreshToken;
    } catch {
      throw error; // CLI file unreadable — the original rejection is the real news
    }
    // Same token means the CLI has not moved on either: genuinely revoked.
    if (!cliToken || cliToken === seed.refreshToken) throw error;

    clearStored(backend);
    return refreshCredential(backend, { ...seed, refreshToken: cliToken });
  }
}

export async function getFreshCredential(backend: BackendId): Promise<Credential> {
  const credential = getCredential(backend);
  if (!credential.refresh || !canRefresh(backend) || !needsRefresh(credential.expiresAt)) {
    return credential;
  }
  const refreshed = await refreshOrReseed(backend, credential, credential.refresh);
  const updated: Credential = {
    ...credential,
    token: refreshed.accessToken,
    expiresAt: refreshed.expiresAt,
    headers: refreshed.headers ?? credential.headers,
    source: `${credential.source.replace(" (refreshed)", "")} (refreshed)`,
    refresh: { ...credential.refresh, refreshToken: refreshed.refreshToken },
  };
  cache.set(backend, updated);
  return updated;
}

export function hasCredential(backend: BackendId): boolean {
  try {
    getCredential(backend);
    return true;
  } catch {
    return false;
  }
}

/** Backends whose credentials resolved. Drives which models `/v1/models` lists. */
export function availableBackends(): Set<BackendId> {
  const available = new Set<BackendId>();
  for (const backend of Object.keys(LOADERS) as BackendId[]) {
    if (hasCredential(backend)) available.add(backend);
  }
  return available;
}

export interface CredentialStatus {
  backend: BackendId;
  ok: boolean;
  source: string;
  detail: string;
  expiresInMinutes: number | null;
}

/** Non-throwing survey for `sublet doctor`. Never reveals a secret. */
export function surveyCredentials(): CredentialStatus[] {
  return (Object.keys(LOADERS) as BackendId[]).map((backend) => {
    try {
      const credential = getCredential(backend);
      const expiresIn = credential.expiresAt != null
        ? Math.round((credential.expiresAt - Date.now()) / 60_000)
        : null;
      return {
        backend,
        ok: expiresIn == null || expiresIn > 0,
        source: credential.source,
        detail: expiresIn == null
          ? `token present (${credential.token.length} chars)`
          : expiresIn > 0
            ? `expires in ${expiresIn} min`
            : `EXPIRED ${-expiresIn} min ago`,
        expiresInMinutes: expiresIn,
      };
    } catch (error) {
      const failure = error as CredentialError;
      return {
        backend,
        ok: false,
        source: "—",
        detail: `${failure.message} · remedy: ${failure.remedy}`,
        expiresInMinutes: null,
      };
    }
  });
}

/** Test seam: drop cached credentials so a test can vary the environment. */
export function resetCredentialCache(): void {
  cache.clear();
}

/**
 * Drop our stored copy after the upstream rejected it.
 *
 * A stored credential can look entirely healthy — unexpired, refreshed a minute
 * ago — and still belong to a token family the provider has since invalidated.
 * A re-login does exactly that: the CLI gets a new family and ours keeps
 * refreshing within the dead one, so `refreshedAt` stays newer than the CLI's
 * `iat` and the recency rule keeps choosing the corpse. Observed after a
 * `grok login`: every call 401'd while the store looked fine, and the only way
 * out was deleting the file by hand.
 *
 * Only the upstream can settle this, and it does so with a 401. Dropping ours
 * then lets the next request fall back to the CLI's copy — the one the user just
 * refreshed. Deliberately not an in-request retry: the body may already be a
 * consumed stream, and one self-healed request later is worth more than a
 * fragile replay.
 */
export function invalidateStoredCredential(backend: BackendId): void {
  // Expire the access token rather than deleting the entry.
  //
  // A 401 condemns the access token; it says nothing about the refresh token
  // beside it. Deleting the whole record throws away a rotation we may have
  // just earned and leaves only the CLI's copy — which, if we had refreshed
  // since, is the one already spent. Observed: every model answering while
  // `doctor` reported the refresh chain broken, because the good refresh token
  // had been discarded along with the dead access token.
  //
  // Zeroing the expiry makes the next request refresh through the stored token,
  // and `refreshOrReseed` already falls back to the CLI's copy if that refresh
  // is itself rejected — which is the case where the whole family really is
  // revoked. Each failure is then handled by the machinery built for it.
  const stored = readStored(backend);
  if (stored) writeStored(backend, { ...stored, expiresAt: 0 });
  cache.delete(backend);
}
