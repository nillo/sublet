#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CAPABILITY_EVIDENCE } from "../src/catalog/evidence.ts";
import { MODELS } from "../src/catalog/models.ts";

const releaseMode = process.argv.includes("--release");
const maxAgeMs = 30 * 24 * 60 * 60_000;
const failures: string[] = [];
const ids = new Set<string>();

for (const record of CAPABILITY_EVIDENCE) {
  if (record.schemaVersion !== 1) failures.push(`${record.id}: unsupported schemaVersion`);
  if (ids.has(record.id)) failures.push(`${record.id}: duplicate id`);
  ids.add(record.id);
  const timestamp = Date.parse(record.verifiedAt);
  if (!Number.isFinite(timestamp)) failures.push(`${record.id}: invalid verifiedAt`);
  if (releaseMode && Date.now() - timestamp > maxAgeMs) {
    failures.push(`${record.id}: evidence is older than 30 days`);
  }
  try {
    const body = readFileSync(resolve(record.fixture.path));
    const actual = createHash("sha256").update(body).digest("hex");
    if (actual !== record.fixture.sha256) failures.push(`${record.id}: fixture SHA-256 mismatch`);
  } catch (error) {
    failures.push(`${record.id}: fixture unavailable (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

for (const model of MODELS) {
  for (const id of model.evidence) {
    if (!ids.has(id)) failures.push(`${model.backend}:${model.id}: unknown evidence ${id}`);
  }
  if (model.evidence.length === 0) failures.push(`${model.backend}:${model.id}: no evidence`);
  for (const alternate of model.alternates ?? []) {
    if (alternate.evidence.length === 0) {
      failures.push(`${alternate.backend}:${model.id}: no evidence`);
    }
    for (const id of alternate.evidence) {
      if (!ids.has(id)) failures.push(`${alternate.backend}:${model.id}: unknown evidence ${id}`);
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`evidence: ${failure}`);
  process.exit(1);
}

const routes = MODELS.reduce((count, model) => count + 1 + (model.alternates?.length ?? 0), 0);
console.log(
  `evidence ok: ${CAPABILITY_EVIDENCE.length} records, ${routes} routes` +
    (releaseMode ? ", release freshness <=30d" : ""),
);
