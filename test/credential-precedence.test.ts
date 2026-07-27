import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Regression: a stale entry in the proxy's own store shadowed a freshly
 * re-authenticated CLI credential.
 *
 * `getCredential` preferred the stored token whenever it had not nearly
 * expired. After `grok login --device-auth` the CLI holds a credential valid
 * for hours, while our store may still hold one from the superseded — and
 * usually revoked — token family with an hour left on it. Ours won, so every
 * call 401'd on a token the user had just replaced, with nothing on screen to
 * explain why. "I logged in again and it still doesn't work."
 *
 * The first fix compared expiry and was wrong: both credentials carry a ~6h
 * window, so a refresh at 20:00 expires at 02:00 while a login at 20:23 expires
 * at 02:23. The refresh is newer and the login expires later, so an expiry
 * comparison discards the credential it should keep — measured, and it took the
 * grok backend down. The access token is a JWT, so the rule is `iat` (when the
 * CLI obtained it) against `refreshedAt` (when we obtained ours).
 *
 * `store.ts` resolves the home directory once at module evaluation, and Bun
 * serves the same module instance regardless of import query strings — so an
 * in-process HOME override reads the developer's real credentials instead of
 * the fixture. Each case therefore runs in its own process.
 */
let sandbox: string | null = null;

/** A grok access token is a JWT; `iat` is what decides precedence. */
function fakeJwt(issuedAtMs: number, expiresAtMs: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return [
    b64({ alg: "ES256", typ: "at+jwt" }),
    b64({ iat: Math.floor(issuedAtMs / 1000), exp: Math.floor(expiresAtMs / 1000) }),
    "signature-not-verified",
  ].join(".");
}

function seedGrok(opts: {
  cliIssuedAt: number; cliExpiry: number;
  storedRefreshedAt: number; storedExpiry: number;
}): string {
  sandbox = mkdtempSync(join(tmpdir(), "sublet-precedence-"));

  mkdirSync(join(sandbox, ".grok"), { recursive: true });
  writeFileSync(
    join(sandbox, ".grok", "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::client": {
        key: fakeJwt(opts.cliIssuedAt, opts.cliExpiry),
        refresh_token: "cli-refresh-token",
        expires_at: new Date(opts.cliExpiry).toISOString(),
      },
    }),
  );

  mkdirSync(join(sandbox, ".config", "sublet"), { recursive: true });
  writeFileSync(
    join(sandbox, ".config", "sublet", "credentials.json"),
    JSON.stringify({
      grok: {
        accessToken: "stored-access-token",
        refreshToken: "stored-refresh-token",
        expiresAt: opts.storedExpiry,
        refreshedAt: opts.storedRefreshedAt,
      },
    }),
  );
  return sandbox;
}

async function resolveGrokCredential(home: string): Promise<{ token: string; source: string }> {
  const storePath = join(import.meta.dir, "..", "src", "auth", "store.ts");
  const proc = Bun.spawn(
    [
      "bun",
      "-e",
      `const { getCredential } = await import(${JSON.stringify(storePath)});
       const c = getCredential("grok");
       console.log(JSON.stringify({ token: c.token, source: c.source }));`,
    ],
    {
      // XAI_API_KEY would short-circuit file discovery entirely, so it must not
      // leak in from the developer's shell.
      env: { ...process.env, HOME: home, XAI_API_KEY: undefined },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`resolver exited ${code}: ${err.slice(0, 300)}`);
  return JSON.parse(out.trim()) as { token: string; source: string };
}

afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = null;
});

describe("credential precedence between the CLI file and the proxy store", () => {
  const now = Date.now();
  const min = 60_000;

  test("a re-login beats a stored token we refreshed before it", async () => {
    // We refreshed an hour ago; the user logged in a minute ago. Ours belongs to
    // the superseded token family and must be dropped.
    const home = seedGrok({
      cliIssuedAt: now - min, cliExpiry: now + 6 * 60 * min,
      storedRefreshedAt: now - 60 * min, storedExpiry: now + 5 * 60 * min,
    });
    const credential = await resolveGrokCredential(home);
    expect(credential.source).not.toContain("refreshed");
  });

  test("a refreshed token survives a login that merely expires later", async () => {
    // The case the expiry comparison got wrong: login at 20:23 expiring 02:23,
    // our refresh at 21:00 expiring 03:00 — but with the windows arranged so the
    // login's expiry is the later one. Recency, not expiry, decides.
    const home = seedGrok({
      cliIssuedAt: now - 60 * min, cliExpiry: now + 6 * 60 * min,
      storedRefreshedAt: now - 20 * min, storedExpiry: now + 5 * 60 * min,
    });
    const credential = await resolveGrokCredential(home);
    expect(credential.token).toBe("stored-access-token");
    expect(credential.source).toContain("refreshed");
  });

  test("without an iat claim the stored token is kept", async () => {
    // A non-JWT access token gives no recency signal. Keeping ours risks one
    // recoverable 401; discarding it breaks every call.
    const home = seedGrok({
      cliIssuedAt: now - min, cliExpiry: now + 6 * 60 * min,
      storedRefreshedAt: now - 60 * min, storedExpiry: now + 5 * 60 * min,
    });
    const authPath = join(home, ".grok", "auth.json");
    const auth = JSON.parse(await Bun.file(authPath).text());
    auth["https://auth.x.ai::client"].key = "opaque-not-a-jwt";
    writeFileSync(authPath, JSON.stringify(auth));

    const credential = await resolveGrokCredential(home);
    expect(credential.token).toBe("stored-access-token");
  });
});

describe("choosing between multiple grok entries", () => {
  // `~/.grok/auth.json` is keyed by "<issuer>::<client-id>" and a re-login can
  // leave more than one entry. The old condition required both expiries to be
  // present, so the first entry without a usable one became `best` and nothing
  // could replace it — making the choice depend on key order.
  test("the furthest-out expiry wins even when an earlier entry has none", async () => {
    sandbox = mkdtempSync(join(tmpdir(), "sublet-grok-multi-"));
    mkdirSync(join(sandbox, ".grok"), { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(sandbox, ".grok", "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::stale": { key: "stale-token", refresh_token: "r1" },
        "https://auth.x.ai::fresh": {
          key: "fresh-token",
          refresh_token: "r2",
          expires_at: new Date(now + 6 * 3_600_000).toISOString(),
        },
      }),
    );
    const credential = await resolveGrokCredential(sandbox);
    expect(credential.token).toBe("fresh-token");
  });
});
