---
id: models
title: Models
sidebar_position: 3
---

# Models

`bun run models` prints the live catalogue. Slugs follow OpenRouter's naming so
existing apps recognise them.

| slug | routes (default first) | $/MTok in → out | context | structured output |
|---|---|---|---|---|
| `anthropic/claude-opus-5` | claude-max · openrouter | 5 → 25 | 1M | strict ≤3 KB, else tool |
| `anthropic/claude-sonnet-5` | claude-max · openrouter | 3 → 15 | 1M | strict ≤3 KB, else tool |
| `anthropic/claude-haiku-4.5` | claude-max · openrouter | 1 → 5 | 200K | strict ≤3 KB, else tool |
| `z-ai/glm-5.2` | zai · openrouter | 0.673 → 2.116 | 1M | via tool |
| `z-ai/glm-4.6` | zai · openrouter | 0.5 → 2 | 205K | **no schema** |
| `x-ai/grok-4.5` | grok · openrouter | 2 → 6 | 500K | via tool |
| `openai/gpt-5.6-luna` | codex · openrouter | 1 → 6 | 1.05M | strict |
| `openai/gpt-5.6-terra` | codex · openrouter | 2.5 → 15 | 1.05M | strict |
| `openai/gpt-5.6-sol` | codex · openrouter | 5 → 30 | 1.05M | strict |

A ChatGPT subscription reaches three GPT-5.6 tiers, not one. They share the same
1M context and differ 5x in modelled cost, so `luna` is usually the right default
and `sol` is worth its price only when the task needs it. The `-pro` and `-codex`
variants are not available on a ChatGPT account.

**`glm-4.6` is not impaired, it lacks a guarantee.** Chat, streaming, ordinary
tool calls and `response_format: json_object` all work — measured, it returns
valid JSON on the first attempt. What it has no working path for is *schema
guidance*, so a `json_schema` request gets an explicit HTTP 400 naming the
alternatives rather than silent prose. Use `glm-5.2` when you need the schema
honoured.

Aliases are accepted: `opus`, `sonnet`, `haiku`, `glm-5.2`, `glm-4.6`, `grok`, `luna`, `terra`,
`codex`, plus the bare upstream id.

## Models you don't have a subscription for

Requests walk a ladder, so a client whose model list predates `sublet` keeps
working rather than hitting a wall:

| # | condition | result |
|---|---|---|
| 1 | model is in the catalogue | **your subscription** — free |
| 2 | unknown, and `OPENROUTER_API_KEY` is set | **metered via OpenRouter**, real prices |
| 3 | unknown, no OpenRouter | **default model** (`anthropic/claude-haiku-4.5`) |
| 4 | default unresolvable | HTTP 400 |

A missing `model` field also takes the default. Haiku is the default because it
is the cheapest subscription-backed model, so an unroutable request degrades to
something free rather than failing.

### Substitution is never silent

Rung 3 reports what you actually got. A quietly swapped model would corrupt a
benchmark invisibly:

```json
{
  "model": "anthropic/claude-haiku-4.5",
  "sublet": {
    "substituted_for": "google/gemini-2.5-flash",
    "substituted_reason": "requested model is not available; served on the default model"
  }
}
```

| env | effect |
|---|---|
| `SUBLET_DEFAULT_MODEL` | change the default; empty disables rung 3 |
| `SUBLET_METERED_FALLBACK=0` | disable rung 2 — strictly subscription-only |

With an OpenRouter key set, `/v1/models` lists your routes **plus OpenRouter's
full catalogue** (~350 more), because clients routinely validate a requested
model against that list.

## Structured output

`response_format` support differs sharply per backend, so `sublet` runs a ladder
rather than assuming:

| rung | mechanism | guarantee |
|---|---|---|
| 1 | native `json_schema` | grammar-enforced, always valid |
| 2 | forced non-strict tool call | schema-guided, high adherence, **not** guaranteed |
| 3 | local HTTP 400 | — |

Every response reports which ran, so an enforced result is distinguishable from a
best-effort one:

```json
"sublet": { "structured_output_mode": "strict" }
```

:::note GLM-4.6 has no working structured-output path
Measured three ways: `response_format` is ignored (it returns prose), a forced
`tool_choice` consumes the entire budget and emits no tool call, and
`tool_choice: auto` works but is not a guarantee. Rather than advertise a
capability that silently returns prose, its `/v1/models` entry omits
`response_format` and a schema request fails fast with
`structured_output_unsupported`. **Use GLM-5.2 for structured output on z.ai.**
:::
