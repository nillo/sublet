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
 * The rule: the later expiry means the later login.
 *
 * `store.ts` resolves the home directory once at module evaluation, and Bun
 * serves the same module instance regardless of import query strings — so an
 * in-process HOME override reads the developer's real credentials instead of
 * the fixture. Each case therefore runs in its own process.
 */
let sandbox: string | null = null;

function seedGrok(cliExpiryMs: number, storedExpiryMs: number): string {
  sandbox = mkdtempSync(join(tmpdir(), "sublet-precedence-"));

  mkdirSync(join(sandbox, ".grok"), { recursive: true });
  writeFileSync(
    join(sandbox, ".grok", "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::client": {
        key: "cli-access-token",
        refresh_token: "cli-refresh-token",
        expires_at: new Date(cliExpiryMs).toISOString(),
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
        expiresAt: storedExpiryMs,
        refreshedAt: Date.now(),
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
  test("a fresher CLI login beats a stored token that has not yet expired", async () => {
    // The exact shape of the live failure: stored good for another hour, CLI
    // re-authenticated moments ago and good for four.
    const home = seedGrok(Date.now() + 4 * 3_600_000, Date.now() + 3_600_000);
    const credential = await resolveGrokCredential(home);
    expect(credential.token).toBe("cli-access-token");
    expect(credential.source).not.toContain("refreshed");
  });

  test("a stored token still wins when it is the newer of the two", async () => {
    // The ordinary case this precedence exists for: we refreshed after the last
    // login, so ours is current and must not be discarded.
    const home = seedGrok(Date.now() + 3_600_000, Date.now() + 4 * 3_600_000);
    const credential = await resolveGrokCredential(home);
    expect(credential.token).toBe("stored-access-token");
    expect(credential.source).toContain("refreshed");
  });
});
