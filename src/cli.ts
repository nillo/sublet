#!/usr/bin/env bun
/**
 * sublet CLI.
 *
 * `doctor` is the highest-value command here: it turns "it 400s and I don't
 * know why" into one line of output naming the credential, its expiry, and
 * whether the backend actually answered.
 */

import { loadConfig, type ProxyConfig } from "./config.ts";
import { runProxy } from "./server.ts";
import { getCredential, resetCredentialCache, surveyCredentials } from "./auth/store.ts";
import { canRefresh, probeRefreshToken } from "./auth/refresh.ts";
import { allCooldowns } from "./runtime/cooldown.ts";
import { summarizeLogFile } from "./runtime/log.ts";
import { getBackend } from "./backends/registry.ts";
import {
  discoverCliVersions,
  maskStatusLine,
  maskVersionReport,
  PROVIDER_MASKS,
} from "./backends/mask.ts";
import { MODELS, providersFor } from "./catalog/models.ts";
import { perTokenString } from "./catalog/pricing.ts";
import type { BackendId } from "./backends/types.ts";

const GREEN = "[32m";
const RED = "[31m";
const DIM = "[2m";
const RESET = "[0m";

function parseFlags(argv: string[]): { flags: Map<string, string>; positional: string[] } {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) { flags.set(arg.slice(2), next); i += 1; }
        else flags.set(arg.slice(2), "true");
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function configFromFlags(flags: Map<string, string>): Partial<ProxyConfig> {
  const overrides: Partial<ProxyConfig> = {};
  const host = flags.get("host");
  const port = flags.get("port");
  const token = flags.get("token");
  const pricing = flags.get("pricing");
  const concurrency = flags.get("concurrency");
  const log = flags.get("log");
  const logFile = flags.get("log-file");
  const logMaxBytes = flags.get("log-max-bytes");
  const logKeep = flags.get("log-keep");
  // A typo in a numeric flag used to reach the server as NaN, which then binds
  // nothing and reports nothing. Reject it where the user can still see why.
  const int = (name: string, raw: string, min: number, max: number): number => {
    const value = Number.parseInt(raw, 10);
    if (!Number.isInteger(value) || value < min || value > max) {
      console.error(`${RED}--${name} must be an integer between ${min} and ${max} (got "${raw}")${RESET}`);
      process.exit(2);
    }
    return value;
  };
  const bool = (name: string, raw: string): boolean => {
    const value = raw.trim().toLowerCase();
    if (value === "1" || value === "true" || value === "on" || value === "yes") return true;
    if (value === "0" || value === "false" || value === "off" || value === "no") return false;
    console.error(`${RED}--${name} must be a boolean (got "${raw}")${RESET}`);
    process.exit(2);
  };

  if (host) overrides.host = host;
  if (port) overrides.port = int("port", port, 0, 65535);
  if (token) overrides.token = token;
  if (pricing === "zero" || pricing === "list") overrides.pricingMode = pricing;
  if (concurrency) overrides.maxConcurrency = int("concurrency", concurrency, 1, 1024);
  if (log) overrides.logLevel = log as ProxyConfig["logLevel"];
  if (logFile) overrides.logFile = logFile;
  if (logMaxBytes) overrides.logMaxBytes = int("log-max-bytes", logMaxBytes, 1024, 2_147_483_647);
  if (logKeep) overrides.logKeepFiles = int("log-keep", logKeep, 1, 100);
  if (flags.get("substitute-unknown") === "true") overrides.substituteUnknownModels = true;
  // Bare --mask means on. `--no-mask=false` is deliberately a no-op rather
  // than accidentally enabling the negative flag.
  const mask = flags.get("mask");
  const noMask = flags.get("no-mask");
  if (mask !== undefined) overrides.mask = bool("mask", mask);
  if (noMask !== undefined && bool("no-mask", noMask)) overrides.mask = false;
  return overrides;
}

async function cmdServe(flags: Map<string, string>): Promise<void> {
  const overrides = configFromFlags(flags);
  const config = loadConfig(overrides);
  const handle = await runProxy(overrides);

  const statuses = surveyCredentials();
  const ready = statuses.filter((s) => s.ok);

  console.log(`\nsublet listening on ${handle.url}`);
  console.log(`${DIM}  pricing=${config.pricingMode}  concurrency=${config.maxConcurrency}  auth=${config.token ? "bearer token required" : "none (loopback only)"}  ${maskStatusLine(config.mask)}${RESET}`);
  console.log(`\n  backends ready: ${ready.length > 0 ? ready.map((s) => s.backend).join(", ") : `${RED}none${RESET}`}`);
  for (const status of statuses.filter((s) => !s.ok)) {
    console.log(`${DIM}  unavailable: ${status.backend} — ${status.detail}${RESET}`);
  }
  console.log(`\n  point any OpenAI-compatible app at:`);
  console.log(`    OPENAI_BASE_URL=${handle.url}/v1`);
  console.log(`    OPENROUTER_BASE_URL=${handle.url}/api/v1`);
  console.log(`\n${DIM}  ctrl-c to stop${RESET}\n`);

  const shutdown = (): void => {
    console.log("\nshutting down…");
    void handle.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdDoctor(renew: boolean, flags: Map<string, string>): Promise<void> {
  const config = loadConfig(configFromFlags(flags));
  console.log("\nsublet doctor\n");
  if (config.mask) discoverCliVersions();
  console.log(`mask  ${maskStatusLine(config.mask)}`);
  if (config.mask) {
    console.log(`${DIM}  CLI versions (piped into mask templates):${RESET}`);
    for (const line of maskVersionReport()) {
      console.log(`${DIM}       ${line}${RESET}`);
    }
    for (const [id, profile] of Object.entries(PROVIDER_MASKS)) {
      const staticKeys = [...Object.keys(profile.required), ...Object.keys(profile.mask)];
      const sys = profile.systemPrefix ? "+systemPrefix" : "";
      const ver = profile.versionFrom ? ` versionFrom=${profile.versionFrom}` : "";
      console.log(`${DIM}       ${id.padEnd(12)} ${staticKeys.join(",") || "(none)"}${sys}${ver} — ${profile.note}${RESET}`);
    }
  }

  console.log("\ncredentials");
  const statuses = surveyCredentials();
  for (const status of statuses) {
    const mark = status.ok ? `${GREEN}ok  ${RESET}` : `${RED}FAIL${RESET}`;
    console.log(`  ${mark} ${status.backend.padEnd(12)} ${status.source}`);
    console.log(`${DIM}       ${status.detail}${RESET}`);
    if (status.expiresInMinutes != null && status.expiresInMinutes > 0 && status.expiresInMinutes < 30) {
      console.log(`  ${RED}     ⚠ expires in under 30 minutes${RESET}`);
    }
  }

  // A valid access token with a dead refresh token is the failure that bites
  // hours into a long run. The only conclusive test is to redeem the token —
  // and both providers invalidate it on redemption, so that test *consumes* the
  // thing it reports on. Running `doctor` a dozen times in an afternoon walked
  // Grok's refresh chain to exhaustion exactly that way, which is a health check
  // causing the illness it looks for.
  //
  // So the default reports what can be known without spending anything, and the
  // conclusive test is opt-in.
  console.log("\ntoken renewal");
  for (const status of statuses.filter((s) => s.ok)) {
    const backend = status.backend as BackendId;
    if (!canRefresh(backend)) {
      console.log(`  ${DIM}n/a  ${backend.padEnd(12)} long-lived credential, no refresh needed${RESET}`);
      continue;
    }
    let seed;
    try { seed = getCredential(backend).refresh; } catch { seed = undefined; }
    if (!seed) {
      console.log(`  ${DIM}n/a  ${backend.padEnd(12)} no refresh token stored${RESET}`);
      continue;
    }
    if (!renew) {
      console.log(`  ${DIM}--   ${backend.padEnd(12)} refresh token present, not redeemed (use --renew to verify)${RESET}`);
      continue;
    }
    const probe = await probeRefreshToken(backend, seed);
    const mark = probe.ok ? `${GREEN}ok  ${RESET}` : `${RED}FAIL${RESET}`;
    console.log(`  ${mark} ${backend.padEnd(12)} ${probe.detail}`);
    if (!probe.ok) {
      const remedy = backend === "grok" ? "grok login --device-auth" : `${backend} login`;
      console.log(`  ${RED}     → run \`${remedy}\` before the access token lapses${RESET}`);
    }
  }

  const reachable = statuses.filter((s) => s.ok).map((s) => s.backend as BackendId);
  if (reachable.length === 0) {
    console.log(`\n${RED}no usable credentials — nothing to probe${RESET}\n`);
    process.exitCode = 1;
    return;
  }

  const cooldowns = allCooldowns();
  if (cooldowns.length > 0) {
    console.log("\nactive cooldowns (persisted across restarts)");
    for (const cd of cooldowns) {
      const mins = Math.ceil((cd.until - Date.now()) / 60000);
      console.log(`  ${RED}${cd.kind.padEnd(10)}${RESET} ${cd.backend.padEnd(12)} ${mins} min remaining — ${cd.reason}`);
    }
  }

  if (config.logFile) {
    const summary = summarizeLogFile(config.logFile);
    console.log("\nproxy log (last 24h, safe aggregates)");
    console.log(`  records       ${summary.records}`);
    const renderCounts = (counts: Record<string, number>): string =>
      Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(" ") || "none";
    console.log(`  levels        ${renderCounts(summary.levels)}`);
    console.log(`  HTTP failures ${renderCounts(summary.statuses)}`);
    console.log(`  error codes   ${renderCounts(summary.errorCodes)}`);
    console.log(`  route failures ${renderCounts(summary.routeFailures)}`);
    console.log(`  cooldowns     ${renderCounts(summary.cooldownBackends)}`);
  }

  // A --renew pass performed real refreshes, and both providers invalidate the
  // old access token when they rotate. The new tokens went to disk while the
  // credentials resolved earlier in this run are still in memory, so probing now
  // would use the token the rotation just killed and report a healthy backend as
  // a 401. Re-read what the refresh actually produced.
  if (renew) resetCredentialCache();

  console.log("\nlive backend probes");
  const results = await Promise.all(
    reachable.map(async (id) => {
      const started = Date.now();
      try {
        const health = await getBackend(id, config.mask).health();
        return { id, ...health, ms: Date.now() - started };
      } catch (error) {
        return { id, ok: false, detail: String(error).slice(0, 120), ms: Date.now() - started };
      }
    }),
  );
  for (const result of results) {
    const mark = result.ok ? `${GREEN}ok  ${RESET}` : `${RED}FAIL${RESET}`;
    console.log(`  ${mark} ${result.id.padEnd(12)} ${String(result.ms).padStart(5)}ms  ${result.detail}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    failed.length === 0
      ? `\n${GREEN}all ${results.length} reachable backend(s) answered${RESET}\n`
      : `\n${RED}${failed.length} of ${results.length} backend(s) failed${RESET}\n`,
  );
  if (failed.length > 0) process.exitCode = 1;
}

function cmdModels(flags: Map<string, string>): void {
  const config = loadConfig(configFromFlags(flags));
  const available = new Set(surveyCredentials().filter((s) => s.ok).map((s) => s.backend));

  console.log("\nmodel catalog\n");
  console.log(
    `  ${"id".padEnd(30)}${"backend".padEnd(12)}${"$/MTok in".padStart(10)}${"out".padStart(9)}` +
      `${"ctx".padStart(10)}  json_schema   providers`,
  );
  for (const model of MODELS) {
    const ready = available.has(model.backend);
    const price = config.pricingMode === "zero"
      ? { in: "0", out: "0" }
      : { in: model.pricing.promptPerMTok.toFixed(3), out: model.pricing.completionPerMTok.toFixed(3) };
    const schema = model.caps.jsonSchema === "strict"
      ? `strict${model.caps.maxStrictSchemaBytes ? `<=${model.caps.maxStrictSchemaBytes}B` : ""}`
      : model.caps.jsonSchema;
    const routes = providersFor(model)
      .map((b) => (available.has(b) ? `${GREEN}${b}${RESET}` : `${DIM}${b}${RESET}`))
      .join(" ");
    console.log(
      `  ${model.id.padEnd(30)}${model.backend.padEnd(12)}${price.in.padStart(10)}${price.out.padStart(9)}` +
        `${String(model.contextLength).padStart(10)}  ${schema.padEnd(13)} ${routes}${ready ? "" : ""}`,
    );
  }
  console.log(`\n${DIM}  pick a route with  provider:model  (e.g. "openrouter:z-ai/glm-5.2"),${RESET}`);
  console.log(`${DIM}  the OpenRouter \`provider\` body field, or the x-sublet-provider header.${RESET}`);
  console.log(`${DIM}  green = credential present. per-token prices are decimal strings on /v1/models${RESET}`);
  console.log(`${DIM}  pricing mode: ${config.pricingMode}${RESET}\n`);
}

function usage(): void {
  console.log(`
sublet — subscription-backed OpenAI / OpenRouter / Anthropic gateway

  sublet serve [--host H] [--port N] [--token T] [--pricing list|zero]
                  [--concurrency N] [--log silent|error|info|debug]
                  [--log-file PATH] [--log-max-bytes N] [--log-keep N]
                  [--substitute-unknown] [--mask|--no-mask]
  sublet doctor              check credentials and probe every backend
  sublet models              print the catalog and per-model capabilities

  --mask / --no-mask         best-effort CLI-like headers (default: off).
                             Required protocol headers always remain enabled.

environment
  SUBLET_HOST SUBLET_PORT SUBLET_TOKEN SUBLET_PRICING
  SUBLET_MAX_CONCURRENCY SUBLET_LOG SUBLET_REASONING_BUDGET_GUARD
  SUBLET_MODEL_SUBSTITUTION SUBLET_LOG_FILE SUBLET_LOG_MAX_BYTES SUBLET_LOG_KEEP
  SUBLET_MASK                1|0 (default 0) — see src/backends/mask.ts
`);
}

const { flags, positional } = parseFlags(process.argv.slice(2));
const command = positional[0] ?? "serve";

switch (command) {
  case "serve": await cmdServe(flags); break;
  case "doctor": await cmdDoctor(flags.get("renew") === "true", flags); break;
  case "models": cmdModels(flags); break;
  case "help": case "--help": case "-h": usage(); break;
  default:
    console.error(`unknown command "${command}"`);
    usage();
    process.exitCode = 1;
}
