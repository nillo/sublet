import { describe, expect, test } from "bun:test";
import { CAPABILITY_EVIDENCE, capabilityEvidence } from "../src/catalog/evidence.ts";
import { MODELS } from "../src/catalog/models.ts";
import { modelsResponse } from "../src/catalog/pricing.ts";

describe("capability evidence", () => {
  test("every default and alternate route references known versioned evidence", () => {
    const known = new Set(CAPABILITY_EVIDENCE.map((record) => record.id));
    for (const model of MODELS) {
      expect(model.evidence.length).toBeGreaterThan(0);
      expect(capabilityEvidence(model.evidence)).toHaveLength(model.evidence.length);
      for (const alternate of model.alternates ?? []) {
        expect(alternate.evidence.length).toBeGreaterThan(0);
        for (const id of alternate.evidence) expect(known.has(id)).toBe(true);
      }
    }
  });

  test("/v1/models exposes the evidence id and verification date per route", () => {
    const response = modelsResponse("list", new Set(["zai", "openrouter"]));
    const canonical = response.data.find((entry) => entry["id"] === "z-ai/glm-5.2");
    const metered = response.data.find((entry) => entry["id"] === "openrouter:z-ai/glm-5.2");
    const subscriptionEvidence = canonical?.["sublet"] as Record<string, unknown>;
    const meteredEvidence = metered?.["sublet"] as Record<string, unknown>;

    expect(subscriptionEvidence["evidence_ids"]).toEqual(["zai-oauth-2026-07-26"]);
    expect(subscriptionEvidence["evidence_verified_at"]).toBe("2026-07-26T12:53:48.233Z");
    expect(meteredEvidence["evidence_ids"]).toEqual(["openrouter-catalog-2026-07-26"]);
  });

  test("fixture hashes and ordinary evidence validation pass", async () => {
    const process = Bun.spawn(["bun", "run", "scripts/check-evidence.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, output, error] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    expect(exitCode, error).toBe(0);
    expect(output).toContain("evidence ok");
  });
});
