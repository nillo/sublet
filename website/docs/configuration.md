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

Some subscription backends require protocol or client-version headers. Those
required values and the optional CLI-like header profiles live in one place:
`src/backends/mask.ts` (`PROVIDER_MASKS`).

`--mask` is opt-in and changes HTTP headers only. It does not reproduce a CLI's
TLS stack, compression, request body, timing or session lifecycle. Do not treat
it as an anti-detection or terms-compliance guarantee.

### Version discovery

With mask **on**, `serve` / `doctor` run each local CLI once:

| tool | command | feeds backend(s) |
|---|---|---|
| `claude --version` | → | `claude-max` UA |
| `codex --version` | → | `codex` UA / `version` |
| `grok --version` | → | `grok` `x-grok-client-version` + UA |
| `opencode --version` | → | `zai` UA |

That version is substituted into header templates (`claude-cli/${version} …`,
`grok-shell/${version} …`, …). If a binary is missing, sublet falls back to the
last measured defaults in `FALLBACK_CLI_VERSIONS` (not an error).

This is **not** "run the CLI for every request" — only a one-shot version probe
at startup, then the version string is reused on outbound proxy requests.

| backend | always sent (required) | when mask is on |
|---|---|---|
| `claude-max` | `anthropic-version`, OAuth betas, Claude Code system prefix | versioned `user-agent`, `x-app`, fuller beta list |
| `codex` | `OpenAI-Beta`, `accept: text/event-stream` | `originator: codex_exec`, versioned UA |
| `grok` | versioned `x-grok-client-version` | `grok-shell` UA, `x-grok-client-identifier/mode` |
| `zai` | — | OpenCode-shaped UA + attribution |
| `openrouter` | honest Sublet attribution | no optional emulation |

```bash
bunx sublet serve              # required headers only; no CLI probes
bunx sublet serve --mask       # opt-in header emulation + CLI version probes
SUBLET_MASK=1 bunx sublet serve
bunx sublet doctor --mask      # prints discovered versions + emulated surface
```

Leaving mask off does **not** strip headers the upstream needs to accept the
call (Grok client-version, Anthropic OAuth beta, Codex Responses beta), and it
does not execute local CLI binaries.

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
