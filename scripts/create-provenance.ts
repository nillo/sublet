#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const values = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (key?.startsWith("--") && value) values.set(key.slice(2), value);
}

const artifact = values.get("artifact");
const output = values.get("output");
const commit = values.get("commit");
const runUrl = values.get("run-url");
if (!artifact || !output || !commit || !runUrl) {
  throw new Error("--artifact, --output, --commit and --run-url are required");
}

const digest = createHash("sha256").update(readFileSync(artifact)).digest("hex");
const name = artifact.split("/").at(-1) ?? artifact;
const statement = {
  _type: "https://in-toto.io/Statement/v1",
  subject: [{ name, digest: { sha256: digest } }],
  predicateType: "https://slsa.dev/provenance/v1",
  predicate: {
    buildDefinition: {
      buildType: "https://github.com/proofofwork-agency/sublet/.github/workflows/release.yml@v1",
      externalParameters: { sourceCommit: commit },
      internalParameters: {},
      resolvedDependencies: [{
        uri: "git+https://github.com/proofofwork-agency/sublet",
        digest: { gitCommit: commit },
      }],
    },
    runDetails: {
      builder: { id: runUrl },
      metadata: { invocationId: runUrl },
    },
  },
};
writeFileSync(output, `${JSON.stringify(statement, null, 2)}\n`, { mode: 0o600 });
