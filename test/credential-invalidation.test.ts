import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Regression: a stored credential that the upstream rejects has to be dropped.
 *
 * The recency rule (`iat` vs `refreshedAt`) picks the newer of the CLI's copy
 * and ours. That is right until ours belongs to a token family the provider has
 * invalidated — which is exactly what a re-login does. Ours keeps refreshing
 * inside the dead family, so `refreshedAt` stays newer than the CLI's `iat` and
 * the rule keeps choosing the corpse.
 *
 * Observed after a real `grok login`: the CLI held a credential valid for six
 * hours, the store held one refreshed 53 seconds later, every call 401'd, and
 * the only way out was deleting the store by hand.
 *
 * Only the upstream knows, and it says so with a 401. Each backend's failure
 * path now drops the stored copy, so the next request falls back to the CLI's.
 */
let sandbox: string | null = null;

function seed(): string {
  sandbox = mkdtempSync(join(tmpdir(), "sublet-invalidate-"));
  mkdirSync(join(sandbox, ".config", "sublet"), { recursive: true });
  writeFileSync(
    join(sandbox, ".config", "sublet", "credentials.json"),
    JSON.stringify({
      grok: {
        accessToken: "dead-but-unexpired",
        refreshToken: "dead-family",
        expiresAt: Date.now() + 3_600_000,
        refreshedAt: Date.now(),
      },
      codex: {
        accessToken: "untouched",
        refreshToken: "untouched",
        expiresAt: Date.now() + 3_600_000,
        refreshedAt: Date.now(),
      },
    }),
  );
  return sandbox;
}

/**
 * `store.ts` resolves the home directory once at module load and Bun serves one
 * module instance regardless of import query strings, so the check runs in its
 * own process against a fixture HOME.
 */
async function invalidateInSandbox(home: string): Promise<Record<string, unknown>> {
  const storePath = join(import.meta.dir, "..", "src", "auth", "store.ts");
  const proc = Bun.spawn(
    [
      "bun",
      "-e",
      `const { invalidateStoredCredential } = await import(${JSON.stringify(storePath)});
       invalidateStoredCredential("grok");
       const fs = await import("node:fs");
       const p = ${JSON.stringify(join(home, ".config", "sublet", "credentials.json"))};
       console.log(fs.readFileSync(p, "utf8"));`,
    ],
    { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`exited ${code}: ${err.slice(0, 300)}`);
  return JSON.parse(out.trim()) as Record<string, unknown>;
}

afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = null;
});

describe("invalidating a rejected stored credential", () => {
  test("expires the access token but keeps the refresh token", async () => {
    const store = await invalidateInSandbox(seed());
    const grok = store["grok"] as { expiresAt: number; refreshToken: string } | undefined;

    // A 401 condemns the access token and says nothing about the refresh token
    // beside it. Deleting the record would discard a rotation we may have just
    // earned, leaving only the CLI's copy — which, if we had refreshed since, is
    // the one already spent.
    expect(grok).toBeDefined();
    expect(grok!.expiresAt).toBe(0);
    expect(grok!.refreshToken).toBe("dead-family");

    // A 401 from one provider says nothing about the others.
    expect(store["codex"]).toBeDefined();
  });

  test("every backend's failure path calls it on a 401", async () => {
    // Source-level, because the defect was a missing call and only the call's
    // presence distinguishes a self-healing backend from one that needs a human
    // to delete a file.
    for (const path of [
      "../src/backends/openai-compatible.ts",
      "../src/backends/anthropic/client.ts",
      "../src/backends/codex/client.ts",
    ]) {
      const src = await Bun.file(new URL(path, import.meta.url)).text();
      // Twice per backend: the request path via `fail()`, and the health path,
      // which does its own fetch and never reaches `fail()`. Missing the second
      // made `doctor` report a backend broken that the next real request would
      // have healed by itself.
      const calls = src.match(/if \(response\.status === 401\) invalidateStoredCredential\(this\.id\)/g) ?? [];
      expect(calls.length).toBeGreaterThanOrEqual(2);
    }
  });
});
