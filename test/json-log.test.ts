import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, summarizeLogFile } from "../src/runtime/log.ts";

let sandboxes: string[] = [];

afterEach(() => {
  for (const path of sandboxes) rmSync(path, { recursive: true, force: true });
  sandboxes = [];
});

function sandbox(): string {
  const path = mkdtempSync(join(tmpdir(), "sublet-json-log-"));
  sandboxes.push(path);
  return path;
}

function withoutConsole(run: () => void): void {
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try { run(); } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe("rotating JSONL log", () => {
  test("creates owner-only directories and files and preserves primitive fields", () => {
    const root = sandbox();
    const directory = join(root, "private");
    const path = join(directory, "proxy.jsonl");
    withoutConsole(() => createLogger({
      logLevel: "info",
      logFile: path,
      logMaxBytes: 1024 * 1024,
      logKeepFiles: 2,
    }).info("response", { status: 200, cached: true }));

    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(record["level"]).toBe("info");
    expect(record["event"]).toBe("response");
    expect(record["fields"]).toEqual({ status: 200, cached: true });
  });

  test("redacts and line-safes data before it reaches disk", () => {
    const path = join(sandbox(), "proxy.jsonl");
    const token = `ghp_${"a".repeat(36)}`;
    withoutConsole(() => createLogger({
      logLevel: "info",
      logFile: path,
      logMaxBytes: 1024 * 1024,
      logKeepFiles: 1,
    }).info("unsafe\nrecord", {
      authorization: `Bearer ${token}`,
      refresh_token: "opaque-secret-with-no-known-prefix",
      model: "x\nforged",
    }));

    const raw = readFileSync(path, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    expect(raw).not.toContain(token);
    expect(raw).toContain("[REDACTED]");
    const record = JSON.parse(raw) as { event: string; fields: Record<string, unknown> };
    expect(record.event).toContain("\\n");
    expect(record.fields["refresh_token"]).toBe("[REDACTED]");
    expect(record.fields["model"]).toBe("x\\nforged");
  });

  test("rotates at the configured size and enforces retention", () => {
    const path = join(sandbox(), "proxy.jsonl");
    const logger = createLogger({
      logLevel: "info",
      logFile: path,
      logMaxBytes: 180,
      logKeepFiles: 1,
    });
    withoutConsole(() => {
      for (let index = 0; index < 8; index += 1) {
        logger.info("response", { index, detail: "x".repeat(80) });
      }
    });

    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.2`)).toBe(false);
  });

  test("a file failure disables only the file sink and warns once", () => {
    const directoryAsFile = sandbox();
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = () => {};
    console.error = (line: string) => void errors.push(line);
    try {
      const logger = createLogger({
        logLevel: "info",
        logFile: directoryAsFile,
        logMaxBytes: 1024,
        logKeepFiles: 1,
      });
      logger.info("first");
      logger.info("second");
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("JSONL logging disabled");
    expect(statSync(directoryAsFile).isDirectory()).toBe(true);
    expect(existsSync(`${directoryAsFile}.1`)).toBe(false);
  });

  test("doctor aggregation exposes counts but no request content", () => {
    const path = join(sandbox(), "proxy.jsonl");
    const logger = createLogger({
      logLevel: "debug",
      logFile: path,
      logMaxBytes: 1024 * 1024,
      logKeepFiles: 1,
    });
    withoutConsole(() => {
      logger.info("request failed", { status: 429, code: "rate_limit_exceeded", message: "private prompt" });
      logger.debug("route", { outcome: "error", failure: "unknownModel", requested_model: "private/model" });
      logger.info("cooldown set", { backend: "grok", reason: "private reason" });
    });

    const summary = summarizeLogFile(path);
    expect(summary.records).toBe(3);
    expect(summary.statuses).toEqual({ "429": 1 });
    expect(summary.errorCodes).toEqual({ rate_limit_exceeded: 1 });
    expect(summary.routeFailures).toEqual({ unknownModel: 1 });
    expect(summary.cooldownBackends).toEqual({ grok: 1 });
    expect(JSON.stringify(summary)).not.toContain("private");
  });
});
