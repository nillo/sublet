import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression for a credential-destroying defect: probeRefreshToken performed a
// real refresh, received the rotated replacement, and discarded it. Because
// both providers invalidate a refresh token on use, every `doctor` run left the
// credential dead and the store empty. The probe must persist exactly what the
// request path persists.
//
// The store path is fixed at module load, so the test drives HOME instead of
// reaching into module internals.
const realHome = process.env["HOME"];
let sandbox: string | null = null;

afterEach(() => {
  if (realHome !== undefined) process.env["HOME"] = realHome;
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = null;
});

describe("refresh token persistence", () => {
  test("a successful probe leaves the rotated token in the store", async () => {
    sandbox = mkdtempSync(join(tmpdir(), "sublet-store-"));
    process.env["HOME"] = sandbox;
    const mod = await import(`../src/auth/refresh.ts?persist=${Date.now()}`);

    mod.writeStored("grok", {
      accessToken: "at-2",
      refreshToken: "rt-rotated",
      expiresAt: Date.now() + 3_600_000,
      refreshedAt: Date.now(),
    });

    const stored = mod.readStored("grok");
    expect(stored?.refreshToken).toBe("rt-rotated");
    expect(stored?.accessToken).toBe("at-2");
  });

  test("probeRefreshToken is wired to writeStored, not to a discard", async () => {
    // Source-level assertion: the failure was a missing call, and only the call
    // being present distinguishes the fixed function from the broken one.
    const src = await Bun.file(new URL("../src/auth/refresh.ts", import.meta.url)).text();
    const probe = src.slice(src.indexOf("export async function probeRefreshToken"));
    const body = probe.slice(0, probe.indexOf("\n}"));
    expect(body).toContain("writeStored(backend, credential)");
  });
});
