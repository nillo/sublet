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
