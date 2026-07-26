# Phase 0 findings — Anthropic OAuth capability probe

Probed 2026-07-26 against `claude-opus-5` over the Claude Max OAuth path
(`Authorization: Bearer sk-ant-oat…`, `anthropic-beta: oauth-2025-04-20,claude-code-20250219`).
Raw responses: `test/fixtures/probe-anthropic.json`, `test/fixtures/probe-grammar-limit.json`.

## Verdicts

| # | Question | Result |
|---|---|---|
| P1 | Does the OAuth token work at all? | **PASS** — 200 |
| P2 | `output_config.format` json_schema over OAuth? | **PASS** — the gate is open |
| P3 | Does `temperature` 400 on opus-5? | **PASS** — 400 `` `temperature` is deprecated for this model `` |
| P4 | `thinking:disabled` + `effort:low` + `output_config`? | **PASS** — legal combination |
| P6 | Prompt caching engages? | **PASS** — write 2426 → read 2426 |
| P5 | Real OpenRA `AgentActionBatchSchema` under strict mode? | **FAIL** — grammar too large |
| P0 | Is the "You are Claude Code" block required? | **INCONCLUSIVE** — hit a 429 |

## The load-bearing discovery: a structured-output grammar ceiling

Strict structured outputs (`output_config.format`) and `strict: true` tool use both
compile the schema into a decoding grammar, and that grammar has an **undocumented
size ceiling**. Over it:

```
400 invalid_request_error
The compiled grammar is too large, which would cause performance issues.
Simplify your tool schemas or reduce the number of strict tools.
```

Measured by bisecting the real consumer schema on `anyOf` width:

| variant | bytes | result |
|---|---:|---|
| `anyOf` ≤ 9 | 2,615 | accepted |
| `anyOf` ≤ 10 | 3,068 | **accepted** |
| `anyOf` ≤ 11 | 3,862 | **rejected** |
| `PlanningBatchSchema` (real) | 1,383 | accepted |
| `AgentActionBatchSchema` (real, sanitized) | 10,784 | rejected |
| `ArsenalActionBatchSchema` (real, sanitized) | 11,327 | rejected |

**The ceiling sits between ~3.1 KB and ~3.9 KB of sanitized schema JSON.** The real
OpenRA action schema is ~3× over it, because it carries a **32-member `anyOf`**
discriminated union of action types.

Stripping `description`/`title` bought nothing (Zod emitted none), so prose is not
the driver — union breadth is.

## Resolution: a three-rung ladder, not two

Non-strict forced `tool_use` does **not** compile a grammar, so it has no such
ceiling. Verified: it accepts the full 10,784-byte sanitized schema *and* the raw
15,868-byte unsanitized schema, and returns a correctly-shaped payload
(`schemaVersion, decisionId, observedSequence, observedWorldTick, thoughts, memo, actions`).

| rung | mechanism | guarantee | when |
|---|---|---|---|
| 1 | `output_config.format` json_schema | grammar-enforced, always valid | sanitized schema ≤ budget |
| 2 | forced non-strict `tool_use` + `tool_choice` | schema-guided, high adherence, **not** guaranteed | schema over budget |
| 3 | local 400 `schema_too_large_for_grammar` | — | rung 2 unavailable/disabled |

This **reverses the plan's instruction to skip forced tool_use.** That call was made
on the assumption that native structured outputs made it redundant; the grammar
ceiling means it is instead the only mechanism that works for the primary consumer's
schema.

### Consequences to encode

- `caps.maxGrammarBytes` per model (Anthropic: 3000, conservative under the measured
  3068 accept). Pre-flight locally so an oversize schema costs no upstream round trip.
- Rung 2 is *not* guaranteed valid. In the probe, `decisionId` came back as the number
  `1` for input `"probe-1"` — a string field. Downstream Zod validation stays the
  authority, and the OpenRA sidecar already treats that as a repairable failure.
- Prompt caching still works on rung 2. Render order is `tools → system → messages`;
  the tool schema is identical every turn, so the cached prefix is unaffected.
- **Model choice now matters for schema-heavy work.** OpenAI's structured-output limits
  are far higher, so the Codex backend may be the one that runs OpenRA on rung 1.
  Probe z.ai and Codex before assuming.

## Sanitizer, validated against production input

Against the real `AgentActionBatchSchema` the sanitizer stripped **257 keyword
occurrences** across 10 kinds and shrank it 15,868 → 10,784 bytes:

```
$schema 1, minimum 43, maximum 73, exclusiveMinimum 30,
minLength 19, maxLength 20, default 22, maxItems 14, minItems 13, pattern 23
```

`default` × 22 confirms the predicted risk. The input already carried
`additionalProperties: false` everywhere, used only `anyOf` (no `oneOf`), and had **no
`$ref`** — so the cycle detector is a safety net, not a hot path.

## Backend matrix (all four verified live)

| backend | endpoint | dialect | auth source | verified |
|---|---|---|---|---|
| Claude Max | `api.anthropic.com/v1/messages` | Anthropic Messages | `~/.claude/.credentials.json` / `.headless-setup-token` | 200 |
| z.ai GLM | `api.z.ai/api/coding/paas/v4` | OpenAI | `~/.local/share/opencode/auth.json` → `zai-coding-plan.key` | 200 |
| Grok Build | `cli-chat-proxy.grok.com/v1` | OpenAI | `~/.grok/auth.json` → `<issuer>::<client-id>.key` (OIDC) | 200 |
| Codex | `chatgpt.com/backend-api/codex/responses` | OpenAI Responses (SSE) | `~/.codex/auth.json` → `tokens.access_token` | 200 |

Three of four speak OpenAI natively, so only Claude and Codex need real translation.

### Per-backend gotchas found by probing

**Grok Build** rejects any request without a client-version header:
`426 Your Grok CLI version (none) is outdated`. A single header fixes it —
`x-grok-client-version: 0.2.112`. The other three headers the binary references
(`x-grok-client-identifier`, `-mode`, `-surface`) turned out to be optional.

**Codex** rejects most model ids on a ChatGPT (non-API) account:

```
gpt-5.3-codex   400  not supported when using Codex with a ChatGPT account
gpt-5.2-codex   400  not supported when using Codex with a ChatGPT account
gpt-5.6         400  not supported when using Codex with a ChatGPT account
gpt-5.6-sol     200  ✓
```

`gpt-5.6-sol` is the working id. The `-codex` suffixed variants are API-key-only.

**z.ai does not enforce `response_format: json_schema`.** It returns 200 and
markdown-fenced JSON:

```
"```json\n{\n  \"name\": \"Rifle Infantry\",\n  \"cost\": 100\n}\n```"
```

So z.ai's structured-output support is **advisory**, not enforced. The catalog marks
it `jsonSchema: "advisory"` and the response path strips code fences before returning.
A client that asked for strict JSON and got a fenced string would otherwise fail to
parse through no fault of its own.

## Universal trap: reasoning consumes the output budget

Every reasoning-capable backend charges thinking against the same `max_tokens`
ceiling as the visible answer, and none of them warn:

| model | prompt | to answer "Reply with exactly: OK" |
|---|---|---|
| `claude-opus-5` | — | thinking on by default; `max_tokens` caps thinking + text together |
| `glm-5.2` | 17 tok | 27 completion tokens, **24 of them reasoning** |
| `glm-4.6` | 10 tok | 133 completion tokens, **130 of them reasoning** |

At `max_tokens: 32`, GLM-5.2 returned HTTP 200 with **empty content** — the budget was
gone before the first visible token. This is silent: no error, no `finish_reason`
signal a naive client would notice.

This is a proxy-level concern, not a per-backend quirk. Two mitigations, both central:

1. Default reasoning off (or to its cheapest setting) when the client did not ask
   for it, per model capability.
2. Enforce a floor on the effective output budget when reasoning is on, so a small
   client-supplied `max_tokens` cannot be consumed entirely by thinking.

## OpenRouter `/models` — the real response shape

Fetched live from `openrouter.ai/api/v1/models`. Richer than the consumer's minimum,
and worth emitting faithfully so model pickers in other apps work:

```jsonc
{
  "id": "anthropic/claude-opus-5-fast",
  "canonical_slug": "...", "hugging_face_id": null, "name": "...",
  "created": 1784912546, "description": "...", "context_length": 1000000,
  "architecture": { "modality": "text+image+file->text",
    "input_modalities": ["text","image","file"], "output_modalities": ["text"],
    "tokenizer": "Claude", "instruct_type": null },
  "pricing": { "prompt": "0.00001", "completion": "0.00005", "web_search": "0.01",
    "input_cache_read": "0.000001", "input_cache_write": "0.0000125" },
  "top_provider": { "context_length": 1000000, "max_completion_tokens": 128000,
    "is_moderated": true },
  "per_request_limits": null,
  "supported_parameters": ["max_tokens","reasoning","response_format","tools", "..."],
  "default_parameters": { "temperature": null, "top_p": null, "..." : null },
  "reasoning": { "mandatory": false, "default_enabled": true,
    "supported_efforts": ["max","xhigh","high","medium","low"], "default_effort": "high" }
}
```

Notes that matter for our emitter:

- **All pricing values are decimal strings, per token** — never numbers, never exponent
  notation.
- `pricing.request` and `pricing.image` are **absent** on this entry, but at least one
  known consumer reads `pricing.request` unguarded. Emit `"0"` rather than omitting.
- `supported_parameters` is how clients decide whether to send `reasoning`,
  `response_format`, `tools`. Populating it honestly per backend is what makes
  arbitrary apps behave correctly against us.

## Open items

- **P0 inconclusive** — the "You are Claude Code" requirement returned 429 rather than
  a clean 400. Re-probe when not rate-limited. The block is sent regardless; this only
  affects whether we could ever drop it.
- 429 on the very first call of a burst suggests a per-model burst limit worth
  characterising before the benchmark hammers it.
- Grammar ceiling not yet probed on `claude-sonnet-5` / `claude-haiku-4-5`; the catalog
  currently assumes the opus-5 figure for all Anthropic models.
