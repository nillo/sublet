---
id: configuration
title: Configuration
sidebar_position: 7
---

# Configuration

Environment variables, with CLI flags layered over them.

| env | flag | default |
|---|---|---|
| `SUBLET_HOST` | `--host` | `127.0.0.1` |
| `SUBLET_PORT` | `--port` | `8788` |
| `SUBLET_TOKEN` | `--token` | none |
| `SUBLET_PRICING` | `--pricing` | `list` (or `zero`) |
| `SUBLET_MAX_CONCURRENCY` | `--concurrency` | `4` |
| `SUBLET_LOG` | `--log` | `info` |
| `SUBLET_LOG_FILE` | `--log-file` | none |
| `SUBLET_LOG_MAX_BYTES` | `--log-max-bytes` | `10485760` |
| `SUBLET_LOG_KEEP` | `--log-keep` | `3` |
| `SUBLET_DEFAULT_MODEL` | — | `anthropic/claude-haiku-4.5` |
| `SUBLET_MODEL_SUBSTITUTION` | `--substitute-unknown` | off (`1` enables) |
| `SUBLET_METERED_FALLBACK` | — | on (`0` disables) |
| `SUBLET_REASONING_BUDGET_GUARD` | — | on (`0` disables) |
| `SUBLET_MAX_BODY_BYTES` | — | 32 MiB |
| `SUBLET_MASK` | `--mask` / `--no-mask` | off (`1` / `--mask` enables CLI-like headers) |

## Client header emulation (`SUBLET_MASK`)

Subscription backends are picky about more than the bearer token. Some refuse
calls without a protocol beta flag or a minimum client-version header. Others
tolerate bare requests but behave better when the proxy looks closer to their
CLI.

Required protocol values and optional CLI-like profiles live in one place:
`src/backends/mask.ts` (`PROVIDER_MASKS`). There are two layers per backend:

| layer | when | purpose |
|---|---|---|
| **required** | always | Headers the upstream rejects without. Sent with mask **off**. |
| **mask** | only with `--mask` / `SUBLET_MASK=1` | Best-effort CLI-like identity (User-Agent, originator, stainless, session ids, fuller betas). |

```bash
bunx sublet serve              # required headers only; no CLI probes
bunx sublet serve --mask       # opt-in header emulation + one-shot CLI version probes
SUBLET_MASK=1 bunx sublet serve
bunx sublet doctor --mask      # discovered versions + header surface per backend
```

`--mask` is opt-in and changes **HTTP headers only**. It does not reproduce a
CLI's TLS stack, compression, request body, timing or session lifecycle. Do not
treat it as an anti-detection or terms-compliance guarantee. Default is **off**
so upgrades never silently change the identity presented upstream.

Authorization and `content-type` stay in the backend clients.
`maskHeaders(backend, enabled)` only merges the identity / protocol surface
below.

Leaving mask off does **not** strip headers the upstream needs to accept the
call (Grok client-version, Anthropic OAuth beta, Codex Responses beta), and it
does not execute local CLI binaries.

### Version discovery

With mask **on**, `serve` / `doctor` run each local CLI once at startup and
cache the result. That string is substituted into header templates
(`${version}`, plus platform tokens such as `${arch}`, `${os_label}`,
`${terminal}`). Missing binaries fall back to last measured defaults in
`FALLBACK_CLI_VERSIONS` — not an error.

| tool | command | feeds backend(s) |
|---|---|---|
| Claude Code | `claude --version` | `claude-max` User-Agent |
| Codex | `codex --version` | `codex` User-Agent / `version` |
| Grok | `grok --version` | `grok` `x-grok-client-version` + User-Agent |
| OpenCode | `opencode --version` | `zai` User-Agent |

This is **not** "run the CLI for every request" — only a one-shot version probe
at startup. Serve's banner shows e.g.
`mask=on (claude=2.1.220 codex=0.146.0 …)` or
`mask=off (required headers only)`. Doctor lists each version's source
(`from local CLI`, `fallback`, or `pinned`).

### Headers by backend

| backend | always sent (required) | when mask is on |
|---|---|---|
| `claude-max` | `anthropic-version: 2023-06-01`; OAuth / Claude Code `anthropic-beta` set; Claude Code **system prefix** on the first system block | Versioned `user-agent` (`claude-cli/${version} …`), `x-app: cli`, fuller beta **union**, stainless headers (`x-stainless-*`), `anthropic-dangerous-direct-browser-access` |
| `codex` | `OpenAI-Beta: responses=experimental`; `accept: text/event-stream`; credential also carries `chatgpt-account-id` | `originator: codex_exec`, versioned User-Agent, `version`, `x-codex-beta-features`, process-stable `session-id` / `thread-id` / `x-client-request-id` |
| `grok` | versioned `x-grok-client-version` (HTTP 426 without it) | `grok-shell` User-Agent, `x-grok-client-identifier`, `x-grok-client-mode: headless`, `x-authenticateresponse` |
| `zai` | — | OpenCode-shaped User-Agent + `originator: opencode` |
| `openrouter` | honest Sublet attribution (`HTTP-Referer`, `X-Title: sublet`) | no optional emulation |

#### Per-header detail

**Claude Max (`claude-max`)**

| header / body | layer | notes |
|---|---|---|
| `anthropic-version` | required | Protocol version (`2023-06-01`) |
| `anthropic-beta` | required + mask | Required set opens the Max OAuth path; mask **unions** a fuller Claude Code beta list so tool streaming is not dropped |
| system prefix | always (when defined) | First system block: `You are Claude Code…` — subscription OAuth expects it; **not** gated on `--mask` |
| `user-agent` | mask | `claude-cli/${version} (external, sdk-cli)` |
| `x-app` | mask | `cli` |
| `x-stainless-*` | mask | Arch / OS / package / runtime strings from capture |
| `anthropic-dangerous-direct-browser-access` | mask | Present on captured Claude Code requests |

**Codex**

| header | layer | notes |
|---|---|---|
| `OpenAI-Beta` | required | `responses=experimental` |
| `accept` | required | `text/event-stream` |
| `chatgpt-account-id` | credential | From `~/.codex/auth.json`, not from the mask profile |
| `originator` / `user-agent` / `version` | mask | Codex exec identity |
| `x-codex-beta-features` | mask | e.g. `prevent_idle_sleep,remote_compaction_v2` |
| `session-id`, `thread-id`, `x-client-request-id` | mask (dynamic) | One UUID per process, not per request |

`x-openai-internal-codex-responses-lite` is **not** sent: the real CLI only
pairs it with a full `reasoning.context=all_turns` body, and the header alone
returns 400.

**Grok**

| header | layer | notes |
|---|---|---|
| `x-grok-client-version` | required | Upstream 426s with "version (none) is outdated" without it |
| `user-agent` | mask | `grok-shell/${version} (…; aarch64/x86_64)` |
| `x-grok-client-identifier` / `x-grok-client-mode` | mask | `grok-shell` / `headless` |
| `x-authenticateresponse` | mask | Present on captured shell requests |

**z.ai (`zai`)**

| header | layer | notes |
|---|---|---|
| `user-agent` | mask | OpenCode-shaped: `opencode/${version} … ai-sdk/provider-utils/… runtime/bun/…` |
| `originator` | mask | `opencode` |

**OpenRouter**

| header | layer | notes |
|---|---|---|
| `HTTP-Referer` / `X-Title` | always (attribution helper) | Honest Sublet attribution — never CLI-spoofed |
| mask profile | empty | Optional emulation is intentionally disabled |

### Refreshing the profiles

Header shapes drift. The capture harness and measured fallbacks are:

- `scripts/capture-cli-headers.ts` — spin a local sink, run each CLI once,
  write allowlisted identity headers to `artifacts/cli-header-capture.json`
- `FALLBACK_CLI_VERSIONS` / `PROVIDER_MASKS` in `src/backends/mask.ts` — code
  that actually ships

Re-run the capture script and update `mask.ts` when upstreams start rejecting
headers again.

## Seeing which route a request took

`SUBLET_LOG=debug` (or `--log debug`) adds one `route` line per request before
the request is sent upstream:

```text
route  request_id=chatcmpl-… dialect=openai requested_model=z-ai/glm-5.2
       outcome=resolved decision=providerOrder resolved_model=z-ai/glm-5.2
       backend=openrouter upstream_model=z-ai/glm-5.2 pin=providerHeader
       available_providers=["zai","openrouter"] metered=true metered_fallback=false
```

The `decision` field identifies the resolver branch:

| decision | meaning |
|---|---|
| `catalogDefault` | no preference expressed |
| `missingModelDefault` | the request carried no `model` |
| `modelPrefix` | a `provider:model` prefix bound |
| `openrouterPassthrough` | an `openrouter:` model absent from the local catalogue |
| `providerOrder` | a provider from the caller's order list bound |
| `preferenceFallback` | a preference bound nothing and was ignored |
| `meteredCatalogFallback` | an unknown local model used the live metered catalogue |
| `defaultSubstitution` | an unservable model was replaced by `SUBLET_DEFAULT_MODEL` |

`pin` reports the winning channel: `modelPrefix`, `providerHeader`,
`providerBody`, or `none`. `metered` is true whenever the selected route is
billed; `metered_fallback` is true only when metered routing happened because no
subscription route could serve the request.

Failures use a structured `failure` field:
`unknownPrefixedModel`, `prefixProviderUnavailable`, `unknownModelNoFallback`,
or `providerOrderExhausted`.

When the request omits `model`, `requested_model` is `<omitted>` and
`route_input` shows the configured default that was resolved.

Model ids are caller-controlled. Log messages and field names are redacted,
escaped to one physical line, and length-capped. Redaction covers known
credential formats but cannot guarantee that every opaque secret is recognized,
so avoid placing secrets in model ids or other request fields.

## Benchmark mode

Two variables matter whenever a run's *results* are going to be published:

```bash
SUBLET_DEFAULT_MODEL= SUBLET_METERED_FALLBACK=0 bun run serve
```

An explicitly unknown model returns 400 by default. An omitted `model` still
uses `SUBLET_DEFAULT_MODEL`. `SUBLET_MODEL_SUBSTITUTION=1` opts into replacing
an unknown model and reports `substituted_for`; benchmarks should leave this
off. `SUBLET_METERED_FALLBACK=0` also removes fall-through to billed OpenRouter.

Every response carries `sublet.backend`, `sublet.upstream_model` and
`sublet.provider_pinned`, so a harness can record per call which route actually
answered — `x-ai/grok-4.5` on a subscription and the same id metered are
different entrants, and only the response says which one you got.

## Exposing it beyond localhost

```bash
bun run serve --host 0.0.0.0 --token "$(openssl rand -hex 32)"
```

Binding a non-loopback address without a token is a **startup error**, not a
warning:

```
refusing to bind 0.0.0.0 without a client token.
This process holds live subscription credentials; an unauthenticated non-loopback
bind would let anyone on the network spend your plan.
```

Clients then authenticate with either `Authorization: Bearer <token>` (OpenAI
style) or `x-api-key: <token>` (Anthropic style). `/healthz` stays open but only
reports liveness. `/v1/models` stays reachable for model pickers; without a
valid token it returns a static catalogue that does not disclose installed
credentials. `/v1/health` and the live catalogue view require authentication.

Terminate TLS with Caddy, nginx or Tailscale — `sublet` does not do TLS itself.

## Files it writes

Both mode 0600, atomic temp-file + rename.

| path | holds |
|---|---|
| `~/.config/sublet/credentials.json` | refreshed access/refresh tokens |
| `~/.config/sublet/cooldown.json` | persisted rate-limit and quota cooldowns |
| configured `SUBLET_LOG_FILE` | optional rotating, redacted JSONL events |

It **never** writes to a CLI's own credential file. `~/.claude/.credentials.json`
also holds unrelated MCP OAuth entries, and refresh-token rotation racing the
real CLI is how you get logged out of your own tooling.

Refresh is serialized across processes for the complete exchange:
lock → re-read store → redeem token → persist rotation → unlock. `serve` and
`doctor --renew` therefore cannot spend the same rotating token concurrently.

JSONL files are mode 0600 and newly created parent directories are mode 0700.
`doctor` summarizes the last 24 hours by status, error code, route failure and
cooldown backend without echoing messages, model ids or request ids.

## The reasoning budget guard

Reasoning tokens are charged against the same `max_tokens` ceiling as visible
output on every backend, with no warning. `sublet` raises the effective budget to
a per-model floor when reasoning is active, and reports it as
`sublet.adjusted_max_tokens`.

Set `SUBLET_REASONING_BUDGET_GUARD=0` to pass your number through verbatim, and
expect occasional empty completions with `finish_reason: length` if you do.
