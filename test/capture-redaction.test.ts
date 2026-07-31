import { describe, expect, test } from "bun:test";
import {
  describeCapturedBody,
  redactCaptureHeaders,
} from "../scripts/capture-redaction.ts";

describe("CLI capture redaction", () => {
  test("defaults unknown and credential-bearing header values to redacted", () => {
    const headers = redactCaptureHeaders(new Headers({
      authorization: "Bearer live-secret-value",
      "chatgpt-account-id": "account-uuid",
      "sec-websocket-key": "transport-nonce",
      "x-codex-turn-metadata": '{"cwd":"/Users/private/project"}',
      "user-agent": "codex_exec/1.2.3",
    }));

    expect(headers["authorization"]).toBe("[redacted]");
    expect(headers["chatgpt-account-id"]).toBe("[redacted]");
    expect(headers["sec-websocket-key"]).toBe("[redacted]");
    expect(headers["x-codex-turn-metadata"]).toBe("[redacted]");
    expect(headers["user-agent"]).toBe("codex_exec/1.2.3");
  });

  test("retains JSON shape without retaining primitive values", () => {
    const input = JSON.stringify({
      model: "secret-model",
      messages: [{ role: "user", content: "private prompt" }],
      enabled: true,
      max_tokens: 123,
      temperature: 0.5,
      cwd: "/Users/private/project",
    });
    const output = JSON.stringify(describeCapturedBody(input));

    expect(output).toContain('"model":"[string len=12]"');
    expect(output).toContain('"enabled":"[boolean]"');
    expect(output).toContain('"max_tokens":"[redacted]"');
    expect(output).toContain('"temperature":"[number]"');
    expect(output).toContain('"cwd":"[redacted]"');
    expect(output).not.toContain("private prompt");
    expect(output).not.toContain("/Users/private");
  });

  test("does not retain malformed or non-JSON bodies", () => {
    expect(describeCapturedBody("Bearer secret")).toBe("[non-json body len=13]");
  });
});
