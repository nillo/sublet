/**
 * Per-provider mask profiles, version discovery, and the mask flag.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import {
  FALLBACK_CLI_VERSIONS,
  PROVIDER_MASKS,
  getCliVersions,
  maskHeaders,
  maskStatusLine,
  maskSystemPrefix,
  openRouterAttributionHeaders,
  parseCliVersion,
  resetCliVersions,
  setCliVersions,
} from "../src/backends/mask.ts";
import { getBackend, resetBackendCache } from "../src/backends/registry.ts";
import type { BackendId } from "../src/backends/types.ts";

const BACKENDS: BackendId[] = ["claude-max", "codex", "grok", "zai", "openrouter"];

afterEach(() => {
  resetCliVersions();
  resetBackendCache();
});

describe("PROVIDER_MASKS", () => {
  test("covers every backend id", () => {
    for (const id of BACKENDS) {
      expect(PROVIDER_MASKS[id]).toBeDefined();
      expect(PROVIDER_MASKS[id].note.length).toBeGreaterThan(0);
    }
  });

  test("claude-max keeps the Claude Code system prefix byte-exact", () => {
    expect(maskSystemPrefix("claude-max")).toBe(
      "You are Claude Code, Anthropic's official CLI for Claude.",
    );
  });

  test("version-bearing profiles declare versionFrom", () => {
    expect(PROVIDER_MASKS["claude-max"].versionFrom).toBe("claude");
    expect(PROVIDER_MASKS.codex.versionFrom).toBe("codex");
    expect(PROVIDER_MASKS.grok.versionFrom).toBe("grok");
    expect(PROVIDER_MASKS.zai.versionFrom).toBe("opencode");
    expect(PROVIDER_MASKS.openrouter.mask).toEqual({});
  });
});

describe("parseCliVersion", () => {
  test("pulls semver from common CLI banners", () => {
    expect(parseCliVersion("2.1.220 (Claude Code)")).toBe("2.1.220");
    expect(parseCliVersion("codex-cli 0.146.0")).toBe("0.146.0");
    expect(parseCliVersion("grok 0.2.117 (f1c06093089f) [stable]")).toBe("0.2.117");
    expect(parseCliVersion("1.18.9")).toBe("1.18.9");
    expect(parseCliVersion("no version here")).toBeNull();
  });
});

describe("maskHeaders + versions", () => {
  test("injects pinned CLI versions into templates", () => {
    setCliVersions({
      claude: "9.9.9",
      codex: "8.8.8",
      grok: "7.7.7",
      opencode: "6.6.6",
    });

    const claude = maskHeaders("claude-max", true);
    expect(claude["user-agent"]).toBe("claude-cli/9.9.9 (external, sdk-cli)");
    expect(claude["x-app"]).toBe("cli");
    expect(claude["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(claude["anthropic-beta"]).toContain("claude-code-20250219");
    expect(claude["anthropic-beta"]).toContain("fine-grained-tool-streaming-2025-05-14");
    expect(claude["x-stainless-lang"]).toBe("js");
    expect(claude["x-stainless-runtime"]).toBe("node");
    expect(claude["x-stainless-package-version"]).toBe("0.94.0");

    const codex = maskHeaders("codex", true);
    expect(codex["originator"]).toBe("codex_exec");
    expect(codex["user-agent"]).toContain("codex_exec/8.8.8");
    expect(codex["user-agent"]).toContain("(codex_exec; 8.8.8)");
    expect(codex["version"]).toBe("8.8.8");
    expect(codex["x-codex-beta-features"]).toBe("prevent_idle_sleep,remote_compaction_v2");
    expect(codex["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(codex["session-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(codex["thread-id"]).toBe(codex["session-id"]);
    expect(codex["x-client-request-id"]).toBe(codex["session-id"]);
    // Same process session across calls.
    expect(maskHeaders("codex", true)["session-id"]).toBe(codex["session-id"]);

    const grok = maskHeaders("grok", true);
    expect(grok["x-grok-client-version"]).toBe("7.7.7");
    expect(grok["user-agent"]).toMatch(/^grok-shell\/7\.7\.7 \(macos; aarch64\)$|^grok-shell\/7\.7\.7 \([^;]+; [^)]+\)$/);
    expect(grok["user-agent"]).toContain("grok-shell/7.7.7");
    // Capture uses uname arch (aarch64 on Apple Silicon).
    if (process.arch === "arm64") {
      expect(grok["user-agent"]).toContain("aarch64");
    }
    expect(grok["x-grok-client-identifier"]).toBe("grok-shell");
    expect(grok["x-grok-client-mode"]).toBe("headless");
    expect(grok["x-authenticateresponse"]).toBe("authenticate-response");

    const zai = maskHeaders("zai", true);
    expect(zai["user-agent"]).toContain("opencode/6.6.6");
    expect(zai["user-agent"]).toContain("ai-sdk/provider-utils/4.0.38");
    expect(zai["user-agent"]).toContain("runtime/bun/");
    expect(zai["originator"]).toBe("opencode");
  });

  test("mask off keeps only required headers, still versioned where required", () => {
    setCliVersions({ grok: "1.2.3", codex: "4.5.6" });

    const codex = maskHeaders("codex", false);
    expect(codex["OpenAI-Beta"]).toBe("responses=experimental");
    expect(codex["originator"]).toBeUndefined();
    expect(codex["session_id"]).toBeUndefined();
    expect(codex["user-agent"]).toBeUndefined();

    const claude = maskHeaders("claude-max", false);
    expect(claude["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(claude["user-agent"]).toBeUndefined();
    expect(claude["x-app"]).toBeUndefined();

    const grok = maskHeaders("grok", false);
    // Grok's version header is required even with mask off.
    expect(grok["x-grok-client-version"]).toBe("1.2.3");
    expect(grok["user-agent"]).toBeUndefined();
  });

  test("required-only mode uses fallbacks without probing local CLIs", () => {
    const grok = maskHeaders("grok", false);
    expect(grok["x-grok-client-version"]).toBe(FALLBACK_CLI_VERSIONS.grok);
    expect(getCliVersions().grok.source).toBe("fallback");
  });

  test("system prefix is independent of mask flag", () => {
    expect(maskSystemPrefix("claude-max")).toBeTruthy();
    expect(maskSystemPrefix("codex")).toBeNull();
  });

  test("openRouter attribution is honest when mask is off", () => {
    const honest = openRouterAttributionHeaders();
    expect(honest["X-Title"]).toBe("sublet");
    setCliVersions({ opencode: "1.0.0" });
    expect(maskHeaders("openrouter", true)).toEqual({});
  });

  test("backend cache isolates masked and required-only clients", () => {
    expect(getBackend("codex", true)).not.toBe(getBackend("codex", false));
    expect(getBackend("codex", true)).toBe(getBackend("codex", true));
  });
});

describe("config mask flag", () => {
  test("defaults to off", () => {
    const prev = process.env["SUBLET_MASK"];
    delete process.env["SUBLET_MASK"];
    try {
      expect(loadConfig().mask).toBe(false);
    } finally {
      if (prev === undefined) delete process.env["SUBLET_MASK"];
      else process.env["SUBLET_MASK"] = prev;
    }
  });

  test("SUBLET_MASK=0 disables", () => {
    const prev = process.env["SUBLET_MASK"];
    try {
      process.env["SUBLET_MASK"] = "0";
      expect(loadConfig().mask).toBe(false);
      process.env["SUBLET_MASK"] = "yes";
      expect(loadConfig().mask).toBe(true);
      expect(loadConfig({ mask: false }).mask).toBe(false); // override wins
    } finally {
      if (prev === undefined) delete process.env["SUBLET_MASK"];
      else process.env["SUBLET_MASK"] = prev;
    }
  });

  test("rejects invalid SUBLET_MASK instead of silently enabling", () => {
    const prev = process.env["SUBLET_MASK"];
    process.env["SUBLET_MASK"] = "typo";
    try {
      expect(() => loadConfig()).toThrow("SUBLET_MASK");
    } finally {
      if (prev === undefined) delete process.env["SUBLET_MASK"];
      else process.env["SUBLET_MASK"] = prev;
    }
  });

  test("status line reflects flag and versions", () => {
    setCliVersions({ claude: "1.0.0", codex: "2.0.0", grok: "3.0.0", opencode: "4.0.0" });
    expect(maskStatusLine(true)).toContain("mask=on");
    expect(maskStatusLine(true)).toContain("claude=1.0.0");
    expect(maskStatusLine(false)).toContain("mask=off");
  });
});
