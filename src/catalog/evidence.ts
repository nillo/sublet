/**
 * Versioned provenance for route capabilities.
 *
 * A route may reference more than one record (for example, the base OAuth probe
 * plus the grammar-ceiling probe). Hashes make an edited fixture an explicit
 * catalogue change instead of silently changing the evidence underneath it.
 */

import type { BackendId } from "../backends/types.ts";

export interface CapabilityEvidence {
  schemaVersion: 1;
  id: string;
  verifiedAt: string;
  probe: {
    name: string;
    version: string;
  };
  fixture: {
    path: string;
    sha256: string;
  };
}

export const CAPABILITY_EVIDENCE: readonly CapabilityEvidence[] = [
  {
    schemaVersion: 1,
    id: "claude-oauth-2026-07-26",
    verifiedAt: "2026-07-26T12:46:21.506Z",
    probe: { name: "probe-anthropic", version: "1" },
    fixture: {
      path: "test/fixtures/probe-anthropic.json",
      sha256: "7d7e5b2aa09ef029cc6119338f8aa45b0c0b7098786eb4e47f8f2355a31ab895",
    },
  },
  {
    schemaVersion: 1,
    id: "claude-grammar-2026-07-26",
    verifiedAt: "2026-07-26T12:48:10.935Z",
    probe: { name: "probe-grammar-limit", version: "1" },
    fixture: {
      path: "test/fixtures/probe-grammar-limit.json",
      sha256: "3caee68b4cec75c81580caab06f39bb61bd1e51f13beae9f87a801e12f21616c",
    },
  },
  {
    schemaVersion: 1,
    id: "zai-oauth-2026-07-26",
    verifiedAt: "2026-07-26T12:53:48.233Z",
    probe: { name: "probe-backends", version: "1" },
    fixture: {
      path: "test/fixtures/probe-backends.json",
      sha256: "d3d2b37565c93e0cd320c419345daff67fdad1c1aef4e9276890b4585c067960",
    },
  },
  {
    schemaVersion: 1,
    id: "grok-oauth-2026-07-26",
    verifiedAt: "2026-07-26T23:59:00.000Z",
    probe: { name: "phase-0-findings", version: "1" },
    fixture: {
      path: "docs/phase-0-findings.md",
      sha256: "04bed4edb3ae8e07d1859d483c1954263a42ece1b3bf74520953c8ca3c64e6a5",
    },
  },
  {
    schemaVersion: 1,
    id: "codex-oauth-2026-07-26",
    verifiedAt: "2026-07-26T23:59:00.000Z",
    probe: { name: "phase-0-findings", version: "1" },
    fixture: {
      path: "docs/phase-0-findings.md",
      sha256: "04bed4edb3ae8e07d1859d483c1954263a42ece1b3bf74520953c8ca3c64e6a5",
    },
  },
  {
    schemaVersion: 1,
    id: "openrouter-catalog-2026-07-26",
    verifiedAt: "2026-07-26T23:59:00.000Z",
    probe: { name: "phase-0-findings", version: "1" },
    fixture: {
      path: "docs/phase-0-findings.md",
      sha256: "04bed4edb3ae8e07d1859d483c1954263a42ece1b3bf74520953c8ca3c64e6a5",
    },
  },
] as const;

export const ROUTE_EVIDENCE: Readonly<Record<BackendId, readonly string[]>> = {
  "claude-max": ["claude-oauth-2026-07-26", "claude-grammar-2026-07-26"], // gitleaks:allow — public record ids
  zai: ["zai-oauth-2026-07-26"],
  grok: ["grok-oauth-2026-07-26"],
  codex: ["codex-oauth-2026-07-26"],
  openrouter: ["openrouter-catalog-2026-07-26"],
};

const BY_ID = new Map(CAPABILITY_EVIDENCE.map((record) => [record.id, record]));

export function capabilityEvidence(ids: readonly string[]): CapabilityEvidence[] {
  return ids.flatMap((id) => {
    const record = BY_ID.get(id);
    return record ? [record] : [];
  });
}

export function evidenceVerifiedAt(ids: readonly string[]): string | null {
  const dates = capabilityEvidence(ids).map((record) => record.verifiedAt).sort();
  return dates.at(-1) ?? null;
}
