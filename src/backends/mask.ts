/**
 * Per-provider client header emulation.
 *
 * Some subscription backends require protocol headers, beta flags or a minimum
 * client version. Optional CLI-like headers used to live alongside those
 * required values in individual backends. They now live here so the distinction
 * and every provider's surface are visible in one place.
 *
 * Two layers:
 *   - `required`  — must be sent or the upstream rejects the call (function)
 *   - `mask`      — optional, best-effort CLI-like headers applied when
 *                   `SUBLET_MASK` / `--mask` is on
 *
 * Versioned identity (User-Agent, x-grok-client-version, …) is filled from the
 * **locally installed CLI** when present (`claude --version`, `codex --version`,
 * …). That keeps the wire surface aligned with what the user actually runs,
 * instead of baking a stale version into the repo. Fallbacks are the last
 * versions we measured live (see `scripts/capture-cli-headers.ts`).
 *
 * This changes HTTP headers only. It does not reproduce a CLI's TLS stack,
 * compression, request body, timing or session lifecycle, and therefore is not
 * an anti-detection guarantee. Default is OFF so upgrades do not silently
 * change the identity presented to upstreams.
 */

import { spawnSync } from "node:child_process";
import { arch as osArch, platform as osPlatform, release as osRelease } from "node:os";

import type { BackendId } from "./types.ts";

export type CliTool = "claude" | "codex" | "grok" | "opencode";

export interface ProviderMask {
  /** Always sent — the request fails without these. Version placeholders allowed. */
  required: Record<string, string>;
  /**
   * Extra identity applied only when mask mode is on. These are best-effort
   * CLI-like headers, not a complete or guaranteed client fingerprint.
   * `${version}` is replaced from CLI discovery / fallback.
   */
  mask: Record<string, string>;
  /**
   * Per-request headers when mask is on (session ids, etc.).
   * Called once per outbound request.
   */
  dynamicMask?: () => Record<string, string>;
  /**
   * Anthropic Claude Max: first system block on the OAuth path. Always applied
   * when set (subscription tokens still expect a Claude-Code-shaped prefix).
   */
  systemPrefix?: string;
  /** Which local CLI supplies `${version}` for this backend, if any. */
  versionFrom?: CliTool;
  /** Short note for doctor / docs. */
  note: string;
}

/**
 * Last live-measured fallbacks (`artifacts/cli-header-capture.json` 2026-07-31).
 * Used when the matching CLI binary is missing or `--version` fails.
 */
export const FALLBACK_CLI_VERSIONS: Record<CliTool, string> = {
  claude: "2.1.220",
  codex: "0.146.0",
  grok: "0.2.117",
  opencode: "1.18.9",
};

/** Measured Claude Code stainless package version (not available via --version). */
const CLAUDE_STAINLESS_PACKAGE = "0.94.0";
/** Measured Claude Code embedded Node runtime string. */
const CLAUDE_STAINLESS_NODE = "v26.3.0";
/** Measured OpenCode AI SDK provider-utils version embedded in UA. */
const OPENCODE_AI_SDK = "4.0.38";

/**
 * Static profile shapes. Version-bearing strings use `${version}` and are
 * resolved at request time via {@link maskHeaders}.
 *
 * Source of truth: live CLI capture 2026-07-31 (see artifacts/cli-header-capture.json).
 */
export const PROVIDER_MASKS: Record<BackendId, ProviderMask> = {
  "claude-max": {
    required: {
      "anthropic-version": "2023-06-01",
      // Minimal set that opens the Max OAuth path. Full Claude Code beta list
      // is much longer and changes often — see mask layer.
      "anthropic-beta":
        "oauth-2025-04-20,claude-code-20250219,fine-grained-tool-streaming-2025-05-14",
    },
    mask: {
      // Captured POST /v1/messages
      "user-agent": "claude-cli/${version} (external, sdk-cli)",
      "x-app": "cli",
      "anthropic-dangerous-direct-browser-access": "true",
      // Exact beta set from capture (unioned with required, not replaced).
      "anthropic-beta":
        "oauth-2025-04-20,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13," +
        "context-management-2025-06-27,prompt-caching-scope-2026-01-05,claude-code-20250219," +
        "extended-cache-ttl-2025-04-11",
      "x-stainless-arch": "${arch}",
      "x-stainless-lang": "js",
      "x-stainless-os": "${stainless_os}",
      "x-stainless-package-version": CLAUDE_STAINLESS_PACKAGE,
      "x-stainless-runtime": "node",
      "x-stainless-runtime-version": CLAUDE_STAINLESS_NODE,
    },
    systemPrefix: "You are Claude Code, Anthropic's official CLI for Claude.",
    versionFrom: "claude",
    note: "Claude Code capture: UA, x-app, betas, stainless headers",
  },

  codex: {
    required: {
      // ChatGPT-account Codex path still accepts the experimental Responses beta.
      // Capture of openai_base_url used responses_websockets on GET prewarm only.
      "OpenAI-Beta": "responses=experimental",
      accept: "text/event-stream",
    },
    mask: {
      // Captured POST /v1/responses from `codex exec` 0.146.0
      originator: "codex_exec",
      "user-agent":
        "codex_exec/${version} (${os_label}; ${arch}) ${terminal} (codex_exec; ${version})",
      version: "${version}",
      "x-codex-beta-features": "prevent_idle_sleep,remote_compaction_v2",
      // Do NOT send x-openai-internal-codex-responses-lite: the real CLI only
      // pairs that with a full `reasoning.context=all_turns` body. Alone it 400s:
      // "X-OpenAI-Internal-Codex-Responses-Lite requires reasoning.context …"
    },
    dynamicMask: () => {
      // Capture carries session-id / thread-id / x-client-request-id. One id per
      // process is closer to a real CLI session than a new UUID every request.
      const id = processSessionId();
      return {
        "session-id": id,
        "thread-id": id,
        "x-client-request-id": id,
      };
    },
    versionFrom: "codex",
    note: "Codex exec capture: UA, originator, version, beta features, session ids",
  },

  grok: {
    required: {
      // 426 without this: "Your Grok CLI version (none) is outdated."
      "x-grok-client-version": "${version}",
    },
    mask: {
      // Captured POST /v1/chat/completions — uses aarch64, not arm64.
      "user-agent": "grok-shell/${version} (${os_short}; ${arch_uname})",
      "x-grok-client-identifier": "grok-shell",
      "x-grok-client-mode": "headless",
      "x-authenticateresponse": "authenticate-response",
    },
    versionFrom: "grok",
    note: "Grok shell capture: version, UA aarch64, identifier/mode",
  },

  zai: {
    required: {},
    mask: {
      // Captured OpenCode POST /v1/responses (openai-compatible path).
      "user-agent":
        "opencode/${version} (${os_uname}; ${arch}) ai-sdk/provider-utils/" +
        OPENCODE_AI_SDK +
        " runtime/bun/${bun_version}",
      originator: "opencode",
    },
    versionFrom: "opencode",
    note: "OpenCode capture: full UA + originator (z.ai coding plan client)",
  },

  openrouter: {
    required: {},
    // Official metered API — keep honest Sublet attribution, no CLI spoof.
    mask: {},
    note: "OpenRouter: honest Sublet attribution; no optional emulation",
  },
};

let processSession: string | null = null;
function processSessionId(): string {
  processSession ??= crypto.randomUUID();
  return processSession;
}

// --------------------------------------------------------------------------- version discovery

export interface CliVersionInfo {
  version: string;
  /** `cli` = read from local binary; `fallback` = baked measured default. */
  source: "cli" | "fallback" | "override";
  /** Raw `--version` line, when source is cli. */
  detail?: string;
}

export type CliVersionMap = Record<CliTool, CliVersionInfo>;

let versions: CliVersionMap = defaultVersionMap();
let discovered = false;

function defaultVersionMap(): CliVersionMap {
  return {
    claude: { version: FALLBACK_CLI_VERSIONS.claude, source: "fallback" },
    codex: { version: FALLBACK_CLI_VERSIONS.codex, source: "fallback" },
    grok: { version: FALLBACK_CLI_VERSIONS.grok, source: "fallback" },
    opencode: { version: FALLBACK_CLI_VERSIONS.opencode, source: "fallback" },
  };
}

/** Parse a semver-ish token out of CLI `--version` output. */
export function parseCliVersion(output: string): string | null {
  const m = output.match(/\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/);
  return m?.[1] ?? null;
}

function runVersion(bin: string, args: string[] = ["--version"]): { ok: boolean; text: string } {
  try {
    const result = spawnSync(bin, args, {
      encoding: "utf8",
      timeout: 4_000,
      env: { ...process.env, NO_COLOR: "1" },
    });
    const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    if (result.error || result.status === null) return { ok: false, text: text || String(result.error ?? "") };
    // Some CLIs print version on stderr; accept either stream.
    return { ok: result.status === 0 || Boolean(parseCliVersion(text)), text };
  } catch (error) {
    return { ok: false, text: String(error) };
  }
}

/**
 * Probe local CLIs once and cache the result.
 * Safe to call repeatedly; subsequent calls are no-ops unless `force` is set.
 */
export function discoverCliVersions(options: { force?: boolean } = {}): CliVersionMap {
  if (discovered && !options.force) return versions;

  const next = defaultVersionMap();
  const probes: Array<{ tool: CliTool; bin: string; args?: string[] }> = [
    { tool: "claude", bin: "claude", args: ["--version"] },
    { tool: "codex", bin: "codex", args: ["--version"] },
    { tool: "grok", bin: "grok", args: ["--version"] },
    { tool: "opencode", bin: "opencode", args: ["--version"] },
  ];

  for (const probe of probes) {
    const { ok, text } = runVersion(probe.bin, probe.args);
    const parsed = ok ? parseCliVersion(text) : null;
    if (parsed) {
      const detail = text.split("\n")[0]?.slice(0, 120);
      next[probe.tool] = {
        version: parsed,
        source: "cli",
        ...(detail ? { detail } : {}),
      };
    }
  }

  versions = next;
  discovered = true;
  return versions;
}

/** Test / config hook: pin versions without spawning binaries. */
export function setCliVersions(partial: Partial<Record<CliTool, string>>): void {
  const next = { ...versions };
  for (const [tool, version] of Object.entries(partial) as Array<[CliTool, string]>) {
    if (!version) continue;
    next[tool] = { version, source: "override" };
  }
  versions = next;
  discovered = true;
}

export function getCliVersions(): CliVersionMap {
  return versions;
}

export function resetCliVersions(): void {
  versions = defaultVersionMap();
  discovered = false;
  processSession = null;
  cachedPlatformTokens = null;
}

// --------------------------------------------------------------------------- template resolution

type TemplateToken =
  | "version"
  | "os_label"
  | "os_short"
  | "os_uname"
  | "arch"
  | "arch_uname"
  | "terminal"
  | "stainless_os"
  | "bun_version";

let cachedPlatformTokens: Omit<Record<TemplateToken, string>, "version"> | null = null;

function macProductVersion(): string | null {
  if (osPlatform() !== "darwin") return null;
  try {
    const result = spawnSync("/usr/bin/sw_vers", ["-productVersion"], {
      encoding: "utf8",
      timeout: 1_000,
      env: { ...process.env, NO_COLOR: "1" },
    });
    const value = String(result.stdout ?? "").trim();
    return result.status === 0 && /^\d+(?:\.\d+){1,2}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function platformTokens(): Omit<Record<TemplateToken, string>, "version"> {
  if (cachedPlatformTokens) return cachedPlatformTokens;
  const plat = osPlatform(); // darwin | linux | win32
  const archRaw = osArch(); // arm64 | x64
  const arch = archRaw === "x64" ? "x64" : archRaw;
  // Grok uses uname-style aarch64; Codex/OpenCode/Claude stainless use arm64.
  const archUname = archRaw === "arm64" ? "aarch64" : archRaw === "x64" ? "x86_64" : archRaw;
  const rel = osRelease(); // e.g. 24.6.0 on macOS (kernel)
  // Codex reports the macOS product version, not the Darwin kernel version.
  const macVersion = macProductVersion();
  const osLabel =
    plat === "darwin" ? `Mac OS ${macVersion ?? "unknown"}` :
    plat === "linux" ? `Linux ${rel}` :
    plat === "win32" ? `Windows ${rel}` :
    `${plat} ${rel}`;
  const osShort =
    plat === "darwin" ? "macos" :
    plat === "win32" ? "windows" :
    plat;
  // OpenCode: "darwin 24.6.0"
  const osUname =
    plat === "darwin" ? `darwin ${rel}` :
    plat === "linux" ? `linux ${rel}` :
    plat === "win32" ? `win32 ${rel}` :
    `${plat} ${rel}`;
  // Claude stainless: "MacOS"
  const stainlessOs =
    plat === "darwin" ? "MacOS" :
    plat === "win32" ? "Windows" :
    plat === "linux" ? "Linux" :
    plat;
  const safeHeaderText = (raw: string, fallback: string): string => {
    const cleaned = raw.replace(/[^\x20-\x7e]/g, "").slice(0, 80);
    return cleaned || fallback;
  };
  const terminalProgram = process.env["TERM_PROGRAM"];
  const terminal = terminalProgram
    ? `${safeHeaderText(terminalProgram, "unknown-terminal")}/${safeHeaderText(process.env["TERM_PROGRAM_VERSION"] ?? "0", "0")}`
    : "unknown-terminal/0";
  // Bun.version when running under Bun; otherwise a static fallback.
  const bunVersion =
    typeof Bun !== "undefined" && typeof Bun.version === "string" && Bun.version
      ? Bun.version
      : "1.3.14";
  cachedPlatformTokens = {
    os_label: osLabel,
    os_short: osShort,
    os_uname: osUname,
    arch,
    arch_uname: archUname,
    terminal,
    stainless_os: stainlessOs,
    bun_version: bunVersion,
  };
  return cachedPlatformTokens;
}

function applyTemplate(template: string, version: string): string {
  const tokens: Record<TemplateToken, string> = { version, ...platformTokens() };
  return template.replace(
    /\$\{([a-z_]+)\}/g,
    (_, key: string) => tokens[key as TemplateToken] ?? "",
  );
}

function resolveRecord(
  record: Record<string, string>,
  version: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = applyTemplate(value, version);
  }
  return out;
}

function versionFor(backend: BackendId, discover: boolean): string {
  const tool = PROVIDER_MASKS[backend].versionFrom;
  if (!tool) return FALLBACK_CLI_VERSIONS.opencode;
  // Optional emulation may discover local versions lazily. Required-only mode
  // deliberately stays side-effect free and uses the cached/fallback version.
  if (discover && !discovered) discoverCliVersions();
  return versions[tool].version;
}

/**
 * Headers to merge onto an outbound request for this backend.
 * Does not include Authorization / content-type — those stay in the client.
 *
 * Version placeholders are filled from {@link discoverCliVersions}.
 */
export function maskHeaders(backend: BackendId, enabled = false): Record<string, string> {
  const profile = PROVIDER_MASKS[backend];
  const version = versionFor(backend, enabled);
  const required = resolveRecord(profile.required, version);
  if (!enabled) return required;

  const optional = resolveRecord(profile.mask, version);
  const merged = {
    ...required,
    ...optional,
    ...(profile.dynamicMask?.() ?? {}),
  };
  // Anthropic beta values are a comma-separated capability set. Replacing the
  // required value with the optional profile silently removed tool streaming.
  if (required["anthropic-beta"] && optional["anthropic-beta"]) {
    const values = new Set(
      `${required["anthropic-beta"]},${optional["anthropic-beta"]}`
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    );
    merged["anthropic-beta"] = [...values].join(",");
  }
  return merged;
}

/**
 * Claude Code system prefix, or null when this backend has none.
 * Always returned when defined — the OAuth path needs it regardless of mask.
 */
export function maskSystemPrefix(backend: BackendId): string | null {
  return PROVIDER_MASKS[backend].systemPrefix ?? null;
}

/** Honest OpenRouter attribution, independent of optional header emulation. */
export function openRouterAttributionHeaders(): Record<string, string> {
  return {
    "HTTP-Referer": "https://github.com/proofofwork-agency/sublet",
    "X-Title": "sublet",
  };
}

/** One-line summary for `serve` / `doctor` banners. */
export function maskStatusLine(enabled: boolean): string {
  if (!enabled) return "mask=off (required headers only)";
  if (!discovered) discoverCliVersions();
  const parts = (Object.keys(versions) as CliTool[]).map((tool) => {
    const info = versions[tool];
    const tag = info.source === "cli" ? "" : info.source === "override" ? "@pin" : "@fb";
    return `${tool}=${info.version}${tag}`;
  });
  return `mask=on (${parts.join(" ")})`;
}

/** Multi-line detail for doctor. */
export function maskVersionReport(): string[] {
  if (!discovered) discoverCliVersions();
  return (Object.keys(versions) as CliTool[]).map((tool) => {
    const info = versions[tool];
    const src =
      info.source === "cli" ? "from local CLI" :
      info.source === "override" ? "pinned" :
      "fallback (CLI missing or unreadable)";
    const detail = info.detail ? ` — ${info.detail}` : "";
    return `${tool.padEnd(10)} ${info.version.padEnd(12)} ${src}${detail}`;
  });
}
