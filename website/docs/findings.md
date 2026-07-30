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

All four subscription backends were verified live during capability discovery.
The optional OpenRouter route is tested by the same matrix.

| backend | endpoint | dialect | auth source |
|---|---|---|---|
| Claude Max | `api.anthropic.com/v1/messages` | Anthropic Messages | `~/.claude/.credentials.json` |
| z.ai GLM | `api.z.ai/api/coding/paas/v4` | OpenAI | opencode `auth.json` |
| Grok Build | `cli-chat-proxy.grok.com/v1` | OpenAI | `~/.grok/auth.json` (OIDC) |
| Codex | `chatgpt.com/backend-api/codex/responses` | OpenAI Responses (SSE) | `~/.codex/auth.json` |

Three of four speak OpenAI natively, so only Claude and Codex need real
translation.

### v0.3 live matrix — 31 July 2026

A fresh proxy exposed all five configured backends and exercised 18
model/provider routes. Fifteen routes were fully green and 58 capability checks
passed. The only failures were the three direct Claude Max chat probes, all
blocked by the account's persisted `insufficient_quota` cooldown; Opus, Sonnet
and Haiku passed chat, streaming, tools and structured output through
OpenRouter. Direct z.ai, Grok and Codex routes also passed every capability they
declare.

The two skipped cells were expected: GLM-4.6 declares schema-guided output
unsupported. An omitted-model contract probe selected Haiku, while an explicitly
unknown model returned HTTP 400 `model_not_found`. See the
[v0.3 changelog](/docs/changelog) for the release summary.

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

## Token refresh destroys credentials if you drop the rotation

`doctor` reports whether a refresh token still works, and the only honest way to
answer that is to use it. Both providers here invalidate a refresh token the
moment it is redeemed — which the first implementation assumed was not the case:

```
codex  "Your refresh token has already been used to generate a new access token."
grok   "Refresh token has been revoked"
```

The probe performed a real refresh, received the rotated replacement, and threw
it away. So every health check consumed the credential and left nothing in its
place; the store file was never even created, and the next run reported a dead
token that the previous run had killed. It cost two re-logins in one afternoon
before the pattern was visible.

**A probe that consumes a rotating credential must persist what it receives**,
exactly as the request path does. There is no read-only way to test a refresh.

### Precedence between the CLI's copy and ours

Both files hold a credential and they can disagree, so one has to win.

The first rule compared expiry, and it was wrong in a way that only shows up
after a re-login. Both credentials carry roughly a 6-hour window, so a refresh at
20:00 expires at 02:00 while a login at 20:23 expires at 02:23 — the refresh is
newer, and the login expires later. Comparing expiry therefore discards the
current token and restores a consumed one. It took the backend down within the
hour.

Recency is the question, and expiry does not answer it. The access tokens are
JWTs, so `iat` states when the CLI obtained its copy and `refreshedAt` states
when we obtained ours:

| situation | winner |
|---|---|
| CLI `iat` is later than our `refreshedAt` | the CLI — the user re-authenticated |
| our `refreshedAt` is later | ours — we refreshed after the last login |
| no `iat` available | ours — see below |

The tie-break when recency is unknowable is asymmetric on purpose: keeping a
stale entry costs one recoverable 401, while discarding a good refreshed token
breaks every call until someone logs in again.

Verified by running `doctor` three times back to back and checking, after each
run, both that the store held a *different* refresh token and that resolution
still preferred it. Two consecutive passes are not enough evidence — the earlier
defect survived exactly that test and broke on the third.

## Structured output degrades in two steps, and both were measured

`glm-4.6` is the model with no schema-guided path, and the useful finding is how
narrow that is. Measured directly:

| request | result |
|---|---|
| `response_format: json_schema` | HTTP 400 from the proxy, naming the alternatives |
| `response_format: json_object` | 200, `{"city":"Utrecht","temp_c":14}` first try |
| forced `tool_choice`, 2048 tokens | 502 — reasoning consumed the whole budget |
| forced `tool_choice`, 8192 tokens | no answer within five minutes |

So "GLM-4.6 has no structured output" is too broad a claim: what it lacks is the
*guarantee*, not the ability to emit JSON. Chat, streaming and ordinary tool
calls all pass.

That matters because a 400 is not merely an error — it is the signal a client
uses to fall back. Walking the sequence a consumer actually implements (strict
schema, then `json_object` on a 400, then validate locally) recovers cleanly:

```
1. strict schema        -> HTTP 400   no working structured-output path
2. repair (json_object) -> HTTP 200   {"city": "Utrecht", "temp_c": 14}   valid
```

Which is why the proxy never quietly downgrades a schema request itself. If it
did, the client's own repair accounting would report a success that never
happened.

## Two things that only break on the streaming path

Both were found by review rather than by use, and both matter because the
non-streaming path worked — so nothing looked wrong until a streaming client
tried it.

### A forced structured tool call must be unwrapped on both paths

z.ai and Grok ignore `response_format`, so a `json_schema` request rides on a
forced `emit_structured_response` call whose arguments *are* the answer. The
non-streaming path unwrapped that back into text. The streaming path forwarded
the tool-call deltas verbatim:

```
stream + json_schema, before:  tool_call deltas=1, content=''
stream + json_schema, after:   tool_call deltas=0, content='{"city":"Utrecht"}'
```

A client that asked for JSON got an empty message plus a call to a tool it had
never declared — and since the schema was honoured, nothing upstream had failed.

Two details are easy to get wrong. Arguments arrive in fragments, so they must be
accumulated before being emitted: a partial JSON delta is not JSON. And the
finish reason has to become `stop` rather than `tool_calls`, because the turn
produced exactly what was requested and the caller cannot act on a call it never
made.

### Cooldowns have to be recorded where the failure happens

`noteFailure` and `clearCooldown` were called in each handler's non-streaming
branch only. A 429 or 402 raised mid-stream was therefore forgotten, and a clean
stream never lifted an earlier cooldown.

Since most agent clients stream by default, the persisted cooldowns did nothing
for the common case — a documented feature that was quietly inert wherever it
mattered most.

The interesting part is *why* it was missed. Two handlers, each with a streaming
and a non-streaming branch, is four places to write the same four lines, and the
two that got them were the two that were written first. The fix routes all four
through one pair of helpers, so the next divergence is impossible rather than
merely absent. Adding the missing calls in two more places would have left the
same trap set.

One judgement worth stating: a stream only clears a cooldown if it runs to
completion. A caller that disconnects after the first delta has not shown that
the backend is healthy again.

### Three more that only a second pair of eyes finds

All three worked on the path they were written for and failed on a neighbouring
one, which is why normal use never surfaced them.

**Codex parallel tool calls corrupted each other.** The Responses API interleaves
argument deltas for concurrent calls and tags each with `output_index`. That
field was parsed and ignored; every delta went to the most recently added call.
One call in flight and the newest is also the right one — two, and each call gets
a slice of the other's arguments, so both arrive as invalid JSON for the agent
loop to execute.

**Anthropic streams reported no input tokens.** `message_start` has to go out
before any content, and therefore before the backend has said how large the
prompt was, so it advertises zero. `message_delta` carried only `output_tokens`,
leaving that zero to stand. A streaming client saw a free request — on a proxy
whose point is that `usage.cost` keeps client-side spend caps working. Sending
the full usage block in `message_delta` fixes it: 25 input tokens where it had
reported 0.

**A truncated tool call was reported as a finished one.** When a turn hit the
token ceiling mid-tool-call, the presence of tool calls outranked the upstream's
own `length` finish reason. The caller was told its call was complete and
executed half-built arguments, rather than retrying with a larger budget —
and arguments are the first thing truncation removes.

### A stored credential can be healthy-looking and dead

The recency rule above — CLI `iat` against our `refreshedAt` — is right until our
copy belongs to a token family the provider has invalidated. A re-login does
exactly that: the CLI receives a new family while the proxy keeps refreshing
inside the old one, so `refreshedAt` stays *newer* than the CLI's `iat` and the
rule faithfully keeps choosing the corpse.

Observed after a real `grok login --device-auth`:

```
CLI    iat=12:58:03  access valid until 18:58
store  refreshedAt=12:58:56  access valid until 13:58   <- wins, and 401s
```

Nothing local can tell these apart. The stored entry is unexpired, was refreshed
under a minute ago, and looks better than the alternative. Only the upstream
knows, and it says so with a 401.

So each backend's failure path invalidates the stored copy on a 401 — *both* of
them. The health probe does its own fetch and never reaches `fail()`, so the
first version of this fix healed real traffic and left `doctor` reporting a
backend broken that the very next request would have repaired by itself. That is
the same misleading-in-reverse the health check already had once. Not by
deleting it: a 401 condemns the *access* token and says nothing about the refresh
token beside it, and deleting the record discards a rotation we may have just
earned — leaving only the CLI's copy, which, if we had refreshed since, is the
one already spent. The first version of this fix did delete, and the symptom was
every model answering while `doctor` reported the refresh chain broken.

Zeroing the expiry instead makes the next request refresh through the stored
token, and the existing re-seed already falls back to the CLI when *that* is
rejected — which is the case where the family really is revoked. Deliberately not an in-request retry — the
request body may already be a consumed stream, and one self-healed request later
beats a fragile replay. In practice the sequence is a single 401 followed by
recovery, which is visible in a capability sweep as one failing cell that passes
on a re-run.

Before this, the only cure was deleting `~/.config/sublet/credentials.json` by
hand — after logging in, which is exactly when a user has most reason to believe
they have already fixed it.

### A health check that consumed the health it reported on

`doctor` verified token renewal the only conclusive way there is: by redeeming
the refresh token. Both providers here invalidate a refresh token on redemption,
so the check spent the very thing it was reporting on — and the replacement was
persisted, so a single run was harmless.

A dozen runs in an afternoon were not. Each one redeemed a token, and anything
else refreshing in between — a live request, a capability sweep — left `doctor`
holding a spent one. Grok's chain walked to exhaustion that way, and the symptom
was a re-login that appeared not to help.

The default now reports what can be known for free: whether a refresh token
exists, and how long the access token has left. `doctor --renew` performs the
real redemption for when you want the conclusive answer, and only that path
re-reads the credential cache afterwards — because a rotation invalidates the
access token still held in memory, which otherwise makes the very next probe
report a healthy backend as a 401.

The general shape is worth keeping: a diagnostic that mutates what it measures
has to be opt-in, however useful the answer.

### Two more that reported success they had not earned

**A health check that passed on an empty answer.** `health()` returned `ok` for
any HTTP 200, including one whose `content` was an empty string — which is
exactly what a reasoning model produces when its whole budget goes to thinking.
So `doctor` could vouch for a backend that returns blanks to every caller. Worse,
the probe itself asked for `max_tokens: 1024`, below GLM-4.6's measured 2048
floor, so it could trip the very trap it exists to detect. It now fails on an
empty completion, names the likely cause, and asks for enough headroom to clear
the highest floor in the catalogue.

**Streaming usage in the wrong chunk.** OpenAI delivers usage in a *trailing*
chunk whose `choices` array is empty, and clients written against that read it
nowhere else. Attaching usage to the chunk carrying `finish_reason` meant a
strict client saw none at all — so a spend cap computed from a stream had nothing
to count, on a proxy whose reason for reporting cost is to keep those caps
working. Verified on the wire: one finish chunk, then one usage-only chunk
carrying prompt, completion and cost.

Both belong to the same family as the Anthropic `message_delta` defect above: the
numbers existed, and were delivered somewhere the client was not looking.

### The published package shipped types that resolved to nothing

Source here uses explicit `.ts` import specifiers — Bun resolves them natively
and `allowImportingTsExtensions` permits them. `tsc` copies those specifiers
verbatim into the emitted declarations, and the `.ts` files are not published. So
every `import … from "./config.ts"` in a shipped `.d.ts` pointed at a file absent
from the tarball, and anyone importing the package as a library got no types at
all. True of 19 files and 45 specifiers in 0.1.0.

`rewriteRelativeImportExtensions` looks like the answer and is not: it rewrites
emitted JavaScript, and this build is `emitDeclarationOnly`. A post-build pass
rewrites them to `.js`, which is the correct target rather than a bare specifier
— under `node16` and `bundler` resolution TypeScript maps `./config.js` to the
`./config.d.ts` beside it, which is exactly what ships.

Verified the way it should have been the first time: install the tarball into an
empty project and typecheck an import against it. The remaining `node:http` error
there is the test project lacking `@types/node`, not the package.

Publishing is where a build's assumptions get tested by someone other than the
author, and both defects found this way — this one and the earlier `types`
pointing at `dist/index.d.ts` while tsc wrote `dist/src/index.d.ts` — were
invisible from inside the repo.

### Two last ones, and one the review got backwards

**An abandoned request could take the process down.** Every request runs inside a
`void (async () => …)()`, and its `catch` calls `sendError` — which touches the
socket. A socket the client already dropped can throw from `writeHead` or `end`,
and nothing above catches that: the promise rejects unhandled and Node exits. A
proxy holding live credentials should not die because someone hung up at the
wrong moment, so that last call now has a guard of its own.

**Mixed content in one turn was reordered.** In this dialect a tool result rides
inside a `user` turn, and a turn may mix results with text. The internal shape
gives a tool result its own message, and text parts were emitted after the loop
that pushed those messages — so `[tool_result, "now compare with Berlin"]` came
out as the instruction *before* the result it was written after. Anything
accumulated is now flushed ahead of each result, preserving an order that
carries meaning.

**And one that did not reproduce.** The review reported assistant `tool_use`
blocks being serialised before text on the Anthropic wire. They are not: text
parts are pushed first and tool calls after, which is the correct order. That
makes five review findings checked and refuted, against nineteen confirmed —
worth stating, because the confident ones are not reliably the true ones.

### Three that made the credential failures unreadable

Written up together because they compounded: each one made the others harder to
diagnose, and between them they account for most of a day spent chasing a
credential that kept coming back from the dead.

**The store was read-modify-written without a lock.** The rename is atomic; the
read → modify → write around it is not, and `serve` and `doctor` are separate
processes sharing the file. Both read, both modify their own copy, and the later
writer silently discards the other's update. When the discarded update is a
rotated refresh token, the next refresh presents one the provider has already
invalidated — which is exactly what "the revoked token keeps reappearing" looked
like from outside. An exclusive `wx` lockfile now wraps the sequence, with a
stale lock broken after five seconds so a killed process cannot wedge the proxy.

**A credential failure was cached for the process lifetime.** So logging in to a
CLI had no effect until the proxy restarted — in the one situation where a user
has most reason to expect it to start working, and no signal explaining why it
did not. Failures now expire after a few seconds, which is still enough to keep
a missing credential from re-reading the disk on every request.

**Choosing between multiple grok entries depended on key order.**
`~/.grok/auth.json` is keyed by issuer and client id, and a re-login can leave
more than one. The selection required *both* expiries to be present to prefer a
later one, so the first entry with no usable expiry became the winner and nothing
could replace it. An unparseable expiry now sorts as the earliest rather than as
unbeatable.
