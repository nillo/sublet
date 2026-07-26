---
id: findings
title: Findings
sidebar_position: 8
---

# Findings

Every capability flag in `sublet`'s catalogue was measured against live endpoints
rather than read from documentation. This page is the evidence, because several
findings contradict published metadata and all of them changed the design.

Raw responses live in `test/fixtures/` in the repository.

## Anthropic

Probed against `claude-opus-5` over the Claude Max OAuth path.

| # | question | result |
|---|---|---|
| 1 | Does the OAuth token work at all? | **pass** |
| 2 | Does `output_config.format` json_schema work over OAuth? | **pass** |
| 3 | Does `temperature` 400? | **pass** — it does |
| 4 | Do `thinking:disabled` + `effort` + `output_config` combine? | **pass** |
| 5 | Is the real 10.8 KB consumer schema accepted? | **fail** — grammar too large |
| 6 | Does prompt caching engage? | **pass** — write 2426 → read 2426 |

### `temperature` is rejected, contrary to published metadata

```
400 invalid_request_error
`temperature` is deprecated for this model.
```

OpenRouter's catalogue lists `temperature` under `supported_parameters` for
`anthropic/claude-opus-5`. Trusting that would have shipped a backend that
400s for most OpenAI clients, since nearly all set a default temperature.

`sublet` strips sampling parameters per-model and reports
`sublet.dropped_params`.

### Strict structured outputs have an undocumented grammar ceiling

Strict `output_config.format` and `strict: true` tool use both compile the schema
into a decoding grammar, and that grammar has a size limit:

```
400 The compiled grammar is too large, which would cause performance issues.
    Simplify your tool schemas or reduce the number of strict tools.
```

Bisected by truncating a real schema's `anyOf` width:

| variant | bytes | result |
|---|---:|---|
| `anyOf` ≤ 9 | 2,615 | accepted |
| `anyOf` ≤ 10 | 3,068 | **accepted** |
| `anyOf` ≤ 11 | 3,862 | **rejected** |
| real schema (sanitized) | 10,784 | rejected |

**The ceiling sits between ~3.1 KB and ~3.9 KB.** The schema that exposed it
carries a 32-member `anyOf` discriminated union — not exotic. Stripping
`description`/`title` bought nothing; union breadth is the driver.

### The fix: a three-rung ladder

Non-strict forced `tool_use` compiles no grammar, so it has no ceiling. Verified:
it accepts the full 10,784-byte schema **and** the raw 15,868-byte unsanitized
one, returning a correctly-shaped payload.

| rung | mechanism | guarantee |
|---|---|---|
| 1 | `output_config.format` | grammar-enforced |
| 2 | forced non-strict `tool_use` | schema-guided, **not** guaranteed |
| 3 | local 400 | — |

Prompt caching still works on rung 2: render order is `tools → system →
messages`, and the tool schema is identical every turn.

### Disabling thinking breaks tool calls

The obvious way to stop reasoning eating the output budget is
`thinking: {type: "disabled"}`. On Opus 5 that makes the model write a tool call
into its **visible text** instead of emitting a `tool_use` block:

```json
{
  "stop_reason": "tool_use",
  "content": [{ "type": "text", "text": "<invoke name=\"get_weather\">…" }]
}
```

The turn returns 200, the tool never runs, and no error is raised. In an agent
loop that bogus text then poisons later turns. `sublet` keeps thinking on at the
cheapest effort and solves the budget problem separately.

### The schema sanitizer

Against the real production schema it stripped **257 keyword occurrences** across
10 kinds, shrinking it 15,868 → 10,784 bytes:

```
$schema 1, minimum 43, maximum 73, exclusiveMinimum 30,
minLength 19, maxLength 20, default 22, maxItems 14, minItems 13, pattern 23
```

`default` × 22 is the one to note — most generators emit it and Anthropic rejects
it. The sanitizer is an allowlist rather than a blocklist for that reason.

## The universal trap: reasoning eats the output budget

Every reasoning-capable backend charges thinking against the same `max_tokens`
ceiling as the visible answer, and none of them warn.

| model | prompt | to answer "Reply with exactly: OK" |
|---|---|---|
| `claude-opus-5` | — | thinking on by default; shares `max_tokens` |
| `glm-5.2` | 17 tok | 27 completion tokens, **24 of them reasoning** |
| `glm-4.6` | 10 tok | 133 completion tokens, **130 of them reasoning** |

At `max_tokens: 32`, GLM-5.2 returned **HTTP 200 with empty content**. No error,
no signal a naive client would notice.

z.ai returns the reasoning in a separate `reasoning_content` field, so `content`
being empty looks like a blank answer when it is really a truncation. `sublet`
reads that field, applies a per-model output floor, and raises an explicit
`reasoning_budget_exhausted` error rather than returning a silent blank.

## Backend matrix

All four verified live.

| backend | endpoint | dialect | auth source |
|---|---|---|---|
| Claude Max | `api.anthropic.com/v1/messages` | Anthropic Messages | `~/.claude/.credentials.json` |
| z.ai GLM | `api.z.ai/api/coding/paas/v4` | OpenAI | opencode `auth.json` |
| Grok Build | `cli-chat-proxy.grok.com/v1` | OpenAI | `~/.grok/auth.json` (OIDC) |
| Codex | `chatgpt.com/backend-api/codex/responses` | OpenAI Responses (SSE) | `~/.codex/auth.json` |

Three of four speak OpenAI natively, so only Claude and Codex need real
translation.

### Per-backend gotchas

**Grok Build** rejects any request without a client-version header:
`426 Your Grok CLI version (none) is outdated`. One header fixes it —
`x-grok-client-version`. The other three the binary references turned out
optional.

**Codex** rejects most model ids on a ChatGPT (non-API) account:

```
gpt-5.3-codex   400  not supported when using Codex with a ChatGPT account
gpt-5.6         400  not supported when using Codex with a ChatGPT account
gpt-5.6-sol     200  ✓
```

It also rejects `max_output_tokens` outright, though the public Responses API
accepts it.

**z.ai does not enforce `response_format`.** It returns 200 and markdown-fenced
JSON for a small schema, and prose for a large one. Its support is marked
*advisory*, and schema requests route through a forced tool call instead.

**GLM-4.6 has no working structured-output path at all** — measured three ways.
It is declared unsupported rather than advertised and silently returning prose.

## OAuth refresh

| provider | token endpoint | body encoding | rotates? |
|---|---|---|---|
| Grok | `auth.x.ai/oauth2/token` (from OIDC discovery) | form-encoded | yes |
| Codex | `auth.openai.com/oauth/token` | **JSON** | yes, but reuse allowed |

The encoding differs and a wrong one returns a 400 that reads like a bad token —
so it is per-provider configuration, not a shared assumption.

Grok's access token lasts about six hours, Codex's about ten days. `doctor`
probes renewal explicitly, because a valid access token with a dead refresh token
reports "healthy" right up until it fails.

## OpenRouter `/models`

The live response is richer than the minimum any one consumer needs, and worth
emitting faithfully so third-party model pickers work:

- **All pricing values are per-token decimal strings** — never numbers, never
  exponent notation. `(0.673/1e6).toString()` yields `"6.73e-7"`, which a strict
  decimal parse mishandles.
- `pricing.request` and `pricing.image` are absent on some real entries, but at
  least one consumer reads `pricing.request` unguarded. `sublet` always emits
  them.
- `supported_parameters` is how clients decide whether to send `temperature` at
  all — so populating it honestly per backend is what makes arbitrary apps behave
  correctly.
