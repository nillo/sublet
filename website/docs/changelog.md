---
id: changelog
title: Changelog
sidebar_position: 8
---

# Changelog

Live-provider results below are point-in-time evidence, not an availability
guarantee.

## 0.3.0 — 31 July 2026

### Safer local HTTP boundary

- Browser-origin completion requests and invalid loopback `Host` values are
  rejected when the proxy runs locally without a token.
- Completion POSTs require `Content-Type: application/json`.
- `/healthz` now exposes only `{"status":"ok"}`. Operational details live at
  `/v1/health` behind the normal authentication boundary.
- Unauthenticated model discovery returns a static catalogue without revealing
  installed credentials.

### Predictable routing and refresh

- Explicitly unknown models return HTTP 400 `model_not_found` by default.
  Compatibility substitution requires `SUBLET_MODEL_SUBSTITUTION=1` or
  `--substitute-unknown`.
- Requests that omit `model` still use `SUBLET_DEFAULT_MODEL`.
- Rotating credential refresh is serialized across processes for the complete
  lock → re-read → refresh → persist → unlock cycle.

### Operations and release quality

- The HTTP server is split into focused handlers and shared request lifecycle
  modules.
- Optional CLI-like header emulation is available through `--mask` or
  `SUBLET_MASK=1`. It is disabled by default; required protocol headers still
  go out without it; local CLIs are probed only when mask is on; OpenRouter
  keeps honest Sublet attribution. Full header tables live under
  [Configuration](/docs/configuration#client-header-emulation-sublet_mask).
- Optional rotating JSONL logs are owner-only and available to safe aggregate
  reporting in `sublet doctor`.
- Capability evidence is dated, hash-checked and freshness-gated.
- The keyless regression suite contains 231 tests.
- Release automation adds pinned actions, security scans, SBOM, checksums,
  provenance and a clean consumer-install check.

### Live matrix — 31 July 2026

| result | count |
|---|---:|
| model/provider routes exercised | 18 |
| routes fully green | 15 |
| capability checks passed | 58 |
| declared capability cells skipped | 2 |
| external quota blocks | 3 |

All nine OpenRouter routes, both direct z.ai routes, direct Grok and all three
direct Codex routes passed every capability they declare. The two skipped cells
are GLM-4.6 structured output, which the catalogue deliberately marks
unsupported.

:::note Accepted external condition
The three direct Claude Max routes were stopped by the account's persisted
`insufficient_quota` cooldown. The same Opus, Sonnet and Haiku models passed
chat, streaming, tools and strict structured output through OpenRouter, so the
quota condition was accepted as external availability rather than a v0.3
regression.
:::

The contract probes also confirmed that omitting `model` selects the configured
Haiku default, while an explicitly unknown model returns HTTP 400
`model_not_found`. Grok passed chat, streaming, tools and schema output after a
fresh `grok login --device-auth`.

## 0.2.0 — 27 July 2026

- Initial gateway for OpenAI, OpenRouter and Anthropic clients.
- Subscription routes for Claude Max, z.ai, Grok and Codex, with optional
  OpenRouter fallback.
- Streaming, tool calls, structured output, reasoning budgets, credential
  refresh, cooldown persistence and cost reporting.
