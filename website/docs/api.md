---
id: api
title: API surface
sidebar_position: 6
---

# API surface

| route | notes |
|---|---|
| `POST /v1/chat/completions` | OpenAI + OpenRouter. Also at `/api/v1/…`. |
| `POST /v1/messages` | Anthropic Messages, incl. SSE. Accepts `x-api-key`. |
| `GET /v1/models` | Content-negotiated. **Unauthenticated.** |
| `GET /healthz` | ready backends, in-flight count, active cooldowns |

## Why `/v1/models` is unauthenticated

Clients fetch the catalogue before a key is configured, and at least one real
consumer sends no `Authorization` header at all. Gating it turns "list the
models" into a hard startup failure. It exposes only the public catalogue and
list prices.

## The `sublet` response extension

Every response carries a namespaced object. Strict clients ignore unknown
top-level keys, so it is safe to include.

```json
{
  "sublet": {
    "backend": "claude-max",
    "upstream_model": "claude-opus-5",
    "provider_pinned": false,
    "available_providers": ["claude-max", "openrouter"],
    "structured_output_mode": "tool",
    "dropped_params": ["temperature"],
    "adjusted_max_tokens": 1024,
    "substituted_for": "google/gemini-2.5-flash"
  }
}
```

| field | meaning |
|---|---|
| `backend` | which subscription served it |
| `structured_output_mode` | `strict` (enforced) · `tool` (guided) · `advisory` |
| `dropped_params` | parameters removed because the model rejects them |
| `adjusted_max_tokens` | budget raised to leave room for reasoning |
| `substituted_for` | the model you asked for, when a default was used |

Without these, a stripped `temperature` or a raised `max_tokens` would look like
the model ignoring your request.

## Status codes

They are load-bearing — real clients branch on them.

| code | when | client should |
|---|---|---|
| 400 | malformed request, or a schema this backend can't compile | fix and retry differently |
| 401 | credential dead after refresh | stop |
| 402 | **subscription window exhausted** | stop |
| 404 | unknown model, or model not on the requested provider | — |
| 408 | timed out | treat as a no-op turn |
| 413 | body over the cap | — |
| 429 | short rate limit | back off, honour `Retry-After` |
| 503 | provider overloaded, or proxy at capacity | retry |

### Why quota exhaustion is 402, not 429

A subscription's window can be hours from resetting. Clients clamp 429 cooldowns
to a few minutes, so reporting a five-hour exhaustion as 429 makes them retry and
fail for hours. 402 is understood as "stop, this will not fix itself soon."

`Retry-After` is always an integer number of seconds — some clients parse it
strictly and a float breaks them.

## Streaming

Both dialects stream. The Anthropic path emits the exact event sequence its
clients expect:

```
message_start
  (content_block_start, content_block_delta*, content_block_stop)*
message_delta      ← stop_reason and output token count
message_stop
```

Text and `tool_use` blocks never interleave, and block indices are assigned in
order — Claude Code parses this strictly.
