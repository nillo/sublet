---
id: integrations
title: Integrations
sidebar_position: 5
---

# Integrations

Every integration is a base-URL change. `sublet` serves three dialects from one
process, so pick whichever your client already speaks.

## Claude Code, Cline, OpenCode

These speak the Anthropic Messages API.

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8788
export ANTHROPIC_API_KEY=local
claude
```

Because the backend is chosen by the model slug rather than the wire format,
**Claude Code can run against your z.ai or Grok plan**:

```bash
curl http://127.0.0.1:8788/v1/messages \
  -H 'content-type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{"model":"z-ai/glm-5.2","max_tokens":64,
       "messages":[{"role":"user","content":"Reply with exactly: OK"}]}'
```

`/v1/models` is content-negotiated: a client sending `anthropic-version` gets
Anthropic's catalogue shape, everyone else gets OpenRouter's.

## Any OpenAI SDK

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8788/v1", api_key="local")
client.chat.completions.create(
    model="opus",
    messages=[{"role": "user", "content": "hi"}],
)
```

## OpenRouter-shaped clients

```bash
export OPENROUTER_BASE_URL=http://127.0.0.1:8788/api/v1
export OPENROUTER_API_KEY=local
```

The `/api/v1` alias serves the same handlers as `/v1`.

## A worked example: an LLM benchmark harness

A benchmark that reads model pricing from `/models` and enforces its own spend
cap works unmodified, because `sublet` emits the full OpenRouter catalogue shape
— per-token decimal-string prices included.

```bash
# terminal 1
bun run serve

# terminal 2
export OPENROUTER_BASE_URL=http://127.0.0.1:8788/api/v1
export OPENROUTER_API_KEY=local
node your-harness.js
```

:::tip Confirm you are actually hitting sublet
If something is already bound to your harness's port, it may keep serving with
its old configuration and look like it is working. Check a model whose price
differs between `sublet` and openrouter.ai — Sonnet 5 reads **$3.00/MTok** from
`sublet` and $2.00 from openrouter.ai.

This cost the author an embarrassing number of test runs.
:::

### Why cost is still reported

Marginal cost on a flat-fee subscription is zero, but `usage.cost` reports what
the call *would* have cost metered. Two reasons:

1. Clients enforce their own spend caps from price. Report zero and the ceiling
   becomes zero, silently disabling their runaway-loop circuit breaker — a safety
   regression, not a saving.
2. "What would this have cost metered?" is the question that justifies the proxy
   existing.

`SUBLET_PRICING=zero` opts out and says so in the docs.
