import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendId } from "../src/backends/types.ts";
import { ProxyError } from "../src/errors.ts";
import { withBackendRefreshLock } from "../src/auth/refresh.ts";

let sandboxes: string[] = [];

afterEach(() => {
  for (const path of sandboxes) rmSync(path, { recursive: true, force: true });
  sandboxes = [];
});

function sandbox(): string {
  const path = mkdtempSync(join(tmpdir(), "sublet-refresh-lock-"));
  sandboxes.push(path);
  return path;
}

async function childResult(process: ReturnType<typeof Bun.spawn>): Promise<string> {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout as ReadableStream<Uint8Array>).text(),
    new Response(process.stderr as ReadableStream<Uint8Array>).text(),
    process.exited,
  ]);
  expect(exitCode, stderr).toBe(0);
  return stdout.trim();
}

describe("cross-process refresh serialization", () => {
  test("two processes exchange one rotating token and share the stored result", async () => {
    const home = sandbox();
    const counter = join(home, "token-endpoint-calls");
    const moduleUrl = new URL("../src/auth/refresh.ts", import.meta.url).href;
    const childCode = `
      import { appendFileSync } from "node:fs";
      const mod = await import(${JSON.stringify(moduleUrl)});
      const result = await mod.refreshCredentialWith(
        "grok",
        { refreshToken: "seed-token" },
        async () => {
          appendFileSync(process.env.LOCK_COUNTER, "called\\n");
          await Bun.sleep(250);
          return {
            accessToken: "access-" + process.pid,
            refreshToken: "rotated-" + process.pid,
            expiresAt: Date.now() + 3_600_000,
            refreshedAt: Date.now(),
          };
        },
      );
      process.stdout.write(JSON.stringify(result));
    `;
    const env = { ...process.env, HOME: home, LOCK_COUNTER: counter };
    const first = Bun.spawn(["bun", "--eval", childCode], { env, stdout: "pipe", stderr: "pipe" });
    const second = Bun.spawn(["bun", "--eval", childCode], { env, stdout: "pipe", stderr: "pipe" });
    const [a, b] = await Promise.all([childResult(first), childResult(second)]);

    expect(JSON.parse(a)).toEqual(JSON.parse(b));
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("different provider locks do not block each other", async () => {
    const directory = sandbox();
    const started = Date.now();
    const run = (backend: BackendId) =>
      withBackendRefreshLock(backend, async () => {
        await Bun.sleep(180);
      }, { directory });

    await Promise.all([run("grok"), run("codex")]);
    expect(Date.now() - started).toBeLessThan(320);
  });

  test("a lock owned by a dead process is recovered", async () => {
    const directory = sandbox();
    const lockPath = join(directory, "credentials.grok.refresh.lock");
    writeFileSync(lockPath, JSON.stringify({
      id: "dead-owner",
      pid: 2_147_483_647,
      acquiredAt: Date.now(),
    }));

    await expect(withBackendRefreshLock("grok", async () => "ok", {
      directory,
      timeoutMs: 500,
    })).resolves.toBe("ok");
  });

  test("a live lock times out with a retryable proxy error", async () => {
    const directory = sandbox();
    const lockPath = join(directory, "credentials.codex.refresh.lock");
    writeFileSync(lockPath, JSON.stringify({
      id: "live-owner",
      pid: process.pid,
      acquiredAt: Date.now(),
    }));

    try {
      await withBackendRefreshLock("codex", async () => "unreachable", {
        directory,
        timeoutMs: 80,
        staleMs: 10_000,
      });
      throw new Error("expected lock acquisition to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyError);
      expect((error as ProxyError).status).toBe(503);
      expect((error as ProxyError).retryAfterSeconds).toBeGreaterThan(0);
    }
  });
});
