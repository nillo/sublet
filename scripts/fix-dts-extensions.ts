#!/usr/bin/env bun
/**
 * Rewrite `.ts` specifiers to `.js` in the emitted declarations.
 *
 * The source uses explicit `.ts` import specifiers, which Bun resolves natively
 * and which `allowImportingTsExtensions` permits. `tsc` copies those specifiers
 * verbatim into the `.d.ts` output, and the `.ts` files are not published — so
 * every `import … from "./config.ts"` in a shipped declaration points at a file
 * that is not in the package, and a consumer importing the library gets no types
 * at all. That was true of 19 files in 0.1.0.
 *
 * `rewriteRelativeImportExtensions` does not help here: it rewrites emitted
 * JavaScript, and this build is `emitDeclarationOnly`.
 *
 * `.js` is the correct target rather than a bare specifier: under `node16` and
 * `bundler` resolution TypeScript maps `./config.js` to the `./config.d.ts`
 * sitting beside it, which is exactly what ships.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIST = join(import.meta.dir, "..", "dist");
// Only relative specifiers: a bare package name ending in ".ts" is not ours to
// touch, and neither is anything inside a string that merely looks like one.
const SPECIFIER = /(\bfrom\s+"|\bimport\(")(\.\.?\/[^"]*)\.ts"/g;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (path.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

let touched = 0;
let rewritten = 0;
for (const file of walk(DIST)) {
  const before = readFileSync(file, "utf8");
  const after = before.replace(SPECIFIER, (_m, head: string, spec: string) => {
    rewritten += 1;
    return `${head}${spec}.js"`;
  });
  if (after !== before) {
    writeFileSync(file, after);
    touched += 1;
  }
}

const remaining = walk(DIST).filter((f) => /\bfrom\s+"\.\.?\/[^"]*\.ts"/.test(readFileSync(f, "utf8")));
if (remaining.length > 0) {
  console.error(`fix-dts-extensions: ${remaining.length} file(s) still import .ts — ${remaining[0]}`);
  process.exit(1);
}
console.log(`fix-dts-extensions: rewrote ${rewritten} specifier(s) across ${touched} file(s)`);
