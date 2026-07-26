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
| `SUBLET_DEFAULT_MODEL` | — | `anthropic/claude-haiku-4.5` |
| `SUBLET_METERED_FALLBACK` | — | on (`0` disables) |
| `SUBLET_REASONING_BUDGET_GUARD` | — | on (`0` disables) |
| `SUBLET_MAX_BODY_BYTES` | — | 2 MiB |

## Benchmark mode

Two variables matter whenever a run's *results* are going to be published:

```bash
SUBLET_DEFAULT_MODEL= SUBLET_METERED_FALLBACK=0 bun run serve
```

By default an unknown model id is served on the default model, with
`substituted_for` set in the response. That is the right behaviour for an app
whose model list predates this proxy, and the wrong behaviour for a benchmark:
most clients send `model` and never read it back, so the substitution is
invisible and a rating gets published for a model that never ran. An empty
`SUBLET_DEFAULT_MODEL` turns that case into a 400, and `SUBLET_METERED_FALLBACK=0`
removes any fall-through to billed OpenRouter.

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
style) or `x-api-key: <token>` (Anthropic style). `/v1/models` and `/healthz`
stay open regardless.

Terminate TLS with Caddy, nginx or Tailscale — `sublet` does not do TLS itself.

## Files it writes

Both mode 0600, atomic temp-file + rename.

| path | holds |
|---|---|
| `~/.config/sublet/credentials.json` | refreshed access/refresh tokens |
| `~/.config/sublet/cooldown.json` | persisted rate-limit and quota cooldowns |

It **never** writes to a CLI's own credential file. `~/.claude/.credentials.json`
also holds unrelated MCP OAuth entries, and refresh-token rotation racing the
real CLI is how you get logged out of your own tooling.

## The reasoning budget guard

Reasoning tokens are charged against the same `max_tokens` ceiling as visible
output on every backend, with no warning. `sublet` raises the effective budget to
a per-model floor when reasoning is active, and reports it as
`sublet.adjusted_max_tokens`.

Set `SUBLET_REASONING_BUDGET_GUARD=0` to pass your number through verbatim, and
expect occasional empty completions with `finish_reason: length` if you do.
