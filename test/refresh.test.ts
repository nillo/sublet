import { describe, expect, test } from "bun:test";
import { describeTokenError } from "../src/auth/refresh.ts";

// Regression: doctor reported "Codex refresh token rejected: [object Object]".
// OpenAI's token endpoint returns `error` as an object while the OIDC spec —
// and auth.x.ai — return a string. Interpolating the object discarded the only
// actionable part of the failure.
describe("describeTokenError", () => {
  test("reads OpenAI's object-shaped error instead of stringifying it", () => {
    const detail = describeTokenError(
      { error: { message: "refresh token is expired", type: "invalid_grant" } },
      "{}",
    );
    expect(detail).toBe("refresh token is expired · invalid_grant");
    expect(detail).not.toContain("[object Object]");
  });

  test("still reads the spec-shaped string error", () => {
    expect(describeTokenError({ error: "invalid_grant" }, "{}")).toBe("invalid_grant");
  });

  test("prefers error_description when present", () => {
    expect(
      describeTokenError({ error: "invalid_grant", error_description: "token revoked" }, "{}"),
    ).toBe("token revoked");
  });

  test("falls back to the raw body when the payload carries no error field", () => {
    expect(describeTokenError({}, "gateway exploded")).toBe("gateway exploded");
  });

  test("serialises an unrecognised object rather than losing it", () => {
    expect(describeTokenError({ error: { unexpected: 1 } }, "{}")).toBe('{"unexpected":1}');
  });
});
