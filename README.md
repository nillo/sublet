<div align="center">

# sublet

**Sublet your AI coding-plan subscriptions to your own apps.**

One local endpoint speaking OpenAI, OpenRouter and Anthropic - backed by the
subscriptions you already pay for.

[**Documentation**](https://proofofwork-agency.github.io/sublet/) ·
[Quick start](https://proofofwork-agency.github.io/sublet/docs/quickstart) ·
[Findings](https://proofofwork-agency.github.io/sublet/docs/findings)

[![docs](https://img.shields.io/badge/docs-github.io-1f6feb)](https://proofofwork-agency.github.io/sublet/)
[![tests](https://img.shields.io/badge/tests-194%20passing-2ea043)](#development)
[![runtime deps](https://img.shields.io/badge/runtime%20deps-0-2ea043)](#)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

</div>

---

You pay for Claude Max, a ChatGPT/Codex plan, a z.ai GLM coding plan, Grok Build.
Each is usable only from its own CLI. Everything else you build has to buy the
same models again, metered.

`sublet` puts one endpoint in front of all of them, speaking the dialects apps
already know — so pointing an app at your subscriptions is a base-URL change.

```
your app ──OpenAI ─────┐                    ┌──▶ Claude Max      api.anthropic.com
         ──OpenRouter ─┼──▶ sublet :8788 ───┼──▶ z.ai GLM        api.z.ai
         ──Anthropic ──┘                    ├──▶ Grok Build      cli-chat-proxy.grok.com
                                            ├──▶ Codex/ChatGPT   chatgpt.com
                                            └──▶ OpenRouter      (metered, optional)
```

Bun + TypeScript. **Zero runtime dependencies.**

> [!IMPORTANT]
> **Read [DISCLAIMER.md](DISCLAIMER.md) before using this.**
>
> Coding-plan subscriptions are generally sold for use through the provider's own
> client. Using those credentials from another program may fall outside your
> plan's terms and can result in rate limiting, suspension, or termination of
> your account. **You are responsible for your own compliance** — this project is
> not affiliated with or endorsed by any provider, and is supplied without
> warranty of any kind.
>
> `sublet` binds to loopback and refuses to expose itself without a token for
> exactly that reason.

## Install

`@proofofwork-agency/sublet` is published to **GitHub Packages** and is
**private to the proofofwork-agency organisation** — it is not on the public npm
registry, and `npm install` without the steps below will 404 rather than reach
some other package of the same name.

You need a GitHub token with the `read:packages` scope, and membership of the
org. A classic PAT works; so does `gh auth token` if your CLI login already
carries the scope.

```bash
echo "@proofofwork-agency:registry=https://npm.pkg.github.com" >> ~/.npmrc
echo "//npm.pkg.github.com/:_authToken=$(gh auth token)" >> ~/.npmrc
bun add @proofofwork-agency/sublet
```

`~/.npmrc` then holds a live token, so keep it at mode 600. In CI, prefer
`NODE_AUTH_TOKEN` with a job-scoped `packages: read` permission over writing the
file.

```bash
bunx sublet doctor    # check every credential, probe every backend
bunx sublet serve     # 127.0.0.1:8788
```

Or from a checkout: `bun install && bun run serve`.

No configuration. It reads the credentials your CLIs already wrote — **read-only,
never written back**.

```bash
OPENAI_BASE_URL=http://127.0.0.1:8788/v1            # OpenAI clients
OPENROUTER_BASE_URL=http://127.0.0.1:8788/api/v1    # OpenRouter clients
ANTHROPIC_BASE_URL=http://127.0.0.1:8788            # Claude Code, Cline, OpenCode
```

All three dialects are served from one process, so **Claude Code can run against
your z.ai or Grok plan** — the backend is chosen by the model slug, not by the
wire format the client speaks.

## Credentials

| backend | read from | if missing |
|---|---|---|
| `claude-max` | `~/.claude/.headless-setup-token`, else `~/.claude/.credentials.json` | `claude setup-token > ~/.claude/.headless-setup-token` |
| `zai` | `~/.local/share/opencode/auth.json` → `zai-coding-plan` | `opencode auth login` |
| `grok` | `~/.grok/auth.json` | `grok login --device-auth` |
| `codex` | `~/.codex/auth.json` | `codex login` |
| `openrouter` | `$OPENROUTER_API_KEY` | optional metered fallback |

A missing credential is not a startup failure — that backend's models are simply
absent from `/v1/models`. After you re-login to a CLI, the proxy notices on the
first rejected call and picks up the new credential by itself; expect one 401,
then recovery.

## Models

| slug | routes (default first) | $/MTok in → out | structured output |
|---|---|---|---|
| `anthropic/claude-opus-5` | claude-max · openrouter | 5 → 25 | strict ≤3 KB, else tool |
| `anthropic/claude-sonnet-5` | claude-max · openrouter | 3 → 15 | strict ≤3 KB, else tool |
| `anthropic/claude-haiku-4.5` | claude-max · openrouter | 1 → 5 | strict ≤3 KB, else tool |
| `z-ai/glm-5.2` | zai · openrouter | 0.673 → 2.116 | via tool |
| `z-ai/glm-4.6` | zai · openrouter | 0.5 → 2 | none |
| `x-ai/grok-4.5` | grok · openrouter | 2 → 6 | via tool |
| `openai/gpt-5.6-luna` | codex · openrouter | 1 → 6 | strict |
| `openai/gpt-5.6-terra` | codex · openrouter | 2.5 → 15 | strict |
| `openai/gpt-5.6-sol` | codex · openrouter | 5 → 30 | strict |

Aliases work: `opus`, `sonnet`, `haiku`, `glm-5.2`, `grok`, `luna`, `terra`, `codex`.

A ChatGPT subscription reaches all three GPT-5.6 tiers, which differ 5x in
modelled cost at the same 1M context. `glm-4.6` is the one gap: it has no
*schema-guided* output, so a `json_schema` request gets an explicit 400 rather
than silent prose. Chat, streaming, tool calls and `json_object` all work on it.

## Anything else

Requests walk a ladder, so a client whose model list predates `sublet` keeps
working:

| # | condition | result |
|---|---|---|
| 1 | model is in the catalogue | **your subscription** — free |
| 2 | unknown, `OPENROUTER_API_KEY` set | **metered via OpenRouter**, real prices |
| 3 | unknown, no OpenRouter | **default model** (`anthropic/claude-haiku-4.5`) |
| 4 | default unresolvable | 400 |

Substitution is never silent — rung 3 reports what you actually got, because a
quietly swapped model would corrupt a benchmark invisibly:

```jsonc
"model": "anthropic/claude-haiku-4.5",
"sublet": { "substituted_for": "google/gemini-2.5-flash" }
```

## Picking a provider

Most models are reachable two ways: your subscription, or metered. Subscription
wins by default. Three ways to pin a route:

```jsonc
{"model": "openrouter:z-ai/glm-5.2"}                              // 1. prefix
{"model": "z-ai/glm-5.2", "provider": {"order": ["openrouter"]}}  // 2. OpenRouter's field
// 3. header:  x-sublet-provider: zai,openrouter
```

The prefix outranks the others deliberately — it is the only channel available to
apps that expose a model textbox and nothing else, which is most of them.

## What it handles for you

Every item was found by probing the real endpoints, not by reading docs. Full
evidence in [the findings doc](https://proofofwork-agency.github.io/sublet/docs/findings).

- **`temperature` is dropped where it would 400.** Opus 5, Sonnet 5 and GPT-5.6
  reject it — while OpenRouter's own catalogue *claims* it is supported.
- **Reasoning can't starve your answer.** Thinking shares the `max_tokens`
  ceiling on every backend, silently. GLM-5.2 answered "Reply with exactly: OK"
  using 24 of 27 completion tokens; at `max_tokens: 32` it returned HTTP 200 with
  **empty content**.
- **Structured output degrades in order.** Anthropic compiles strict schemas into
  a decoding grammar with an undocumented ~3 KB ceiling. Over it, `sublet` falls
  to forced non-strict tool use, which has no such limit.
- **Quota exhaustion is 402, not 429**, and cooldowns survive restarts —
  including on the streaming path, which is where agent clients actually live.
- **A re-login is noticed without a restart.** A stored credential can be
  unexpired and still belong to a token family the provider revoked; only the
  upstream knows, and says so with one 401. Expect that 401, then recovery.
- **Cost is reported even though it's free** — `usage.cost` is what the call would
  have cost metered, so client-side spend caps keep working.

## API surface

| route | notes |
|---|---|
| `POST /v1/chat/completions` | + `/api/v1/…` alias. Streaming, tools, `response_format`. |
| `POST /v1/messages` | Anthropic Messages API incl. SSE. Accepts `x-api-key`. |
| `GET /v1/models` | Content-negotiated by `anthropic-version`. **Unauthenticated.** |
| `GET /healthz` | ready backends, in-flight count, active cooldowns |

## Configuration

| env | default |
|---|---|
| `SUBLET_HOST` / `SUBLET_PORT` | `127.0.0.1` / `8788` |
| `SUBLET_TOKEN` | none — required to bind a public interface |
| `SUBLET_PRICING` | `list` (or `zero`) |
| `SUBLET_DEFAULT_MODEL` | `anthropic/claude-haiku-4.5` |
| `SUBLET_METERED_FALLBACK` | on (`0` = subscription-only) |
| `SUBLET_MAX_CONCURRENCY` | `4` |
| `SUBLET_LOG` | `info` |

Binding a non-loopback address without `SUBLET_TOKEN` is a **startup error**, not
a warning: the process holds live subscription credentials.

### Seeing which route a request took

`SUBLET_LOG=debug` (or `--log debug`) adds one `route` line per request, before
the request is sent upstream:

```
route  request_id=chatcmpl-… dialect=openai requested_model=z-ai/glm-5.2
       outcome=resolved decision=providerOrder resolved_model=z-ai/glm-5.2
       backend=openrouter upstream_model=z-ai/glm-5.2 pin=providerHeader
       available_providers=["zai","openrouter"] metered=true metered_fallback=false
```

`decision` is what the resolver actually did, and the distinctions are the point:

| decision | meaning |
|---|---|
| `catalogDefault` | no preference expressed |
| `missingModelDefault` | the request carried no `model` at all |
| `modelPrefix` | a `provider:model` prefix bound |
| `openrouterPassthrough` | `openrouter:` prefix, model not in the local catalogue |
| `providerOrder` | a provider from the caller's order list bound |
| `preferenceFallback` | a preference **was** given, bound nothing, and was ignored |
| `meteredCatalogFallback` | unknown locally, served metered off the live catalogue |
| `defaultSubstitution` | unservable, swapped for `SUBLET_DEFAULT_MODEL` |

`pin` says which channel won — `modelPrefix`, `providerHeader`, `providerBody`,
or `none` — which is the one thing you cannot infer from the response. `metered`
is true whenever the answer is billed; `metered_fallback` is true only when it
was billed *because nothing else could serve it*.

Failures log too, with a `failure` enum rather than the message text:
`unknownPrefixedModel`, `prefixProviderUnavailable`, `unknownModelNoFallback`,
`providerOrderExhausted`.

When the request carries no `model` at all, `requested_model` reads `<omitted>`
and `route_input` shows what the default filled in — otherwise the line would
claim the client asked for something it never named.

**Logs contain caller-supplied text.** Model ids are attacker-controlled, so
every key and value is redacted, then escaped to a single physical line, then
length-capped — in that order, because clipping first can cut a token below the
length its pattern needs and leave a still-secret prefix behind. Newlines,
U+2028/U+2029, ANSI escapes and bidi overrides are all escaped rather than
stripped. Redaction covers this proxy's own credential shapes plus common
third-party token formats and `key=value` secrets, but it is defence in depth,
not a guarantee: an opaque secret matching no known shape will survive. This
applies at the default `info` level too, where 4xx failures log the upstream
error message.

## Development

```bash
bun run check     # typecheck + 194 tests, no network
bun run matrix    # live: every model × route × capability
bun run probe     # capability probe (spends a little quota)
bun run doctor --renew   # also redeems each refresh token — see below
```

Tests are keyless and contact no upstream.

`doctor` does not redeem refresh tokens by default. Both providers invalidate
one on use, so a check that redeems is a check that spends — run it often
enough and it exhausts the chain it is reporting on. `--renew` opts into the
conclusive test.

### Releasing

Publishing goes to the org's private registry, so it needs `write:packages`
rather than `read:packages`. `publishConfig` in `package.json` already points at
GitHub Packages, so no registry flag is needed.

```bash
bun run check                      # never publish a red tree
npm version patch                  # or minor / major
bun run build
npm pack --dry-run                 # confirm: dist + LICENSE/NOTICE/DISCLAIMER, nothing else
npm publish
git push --follow-tags
```

A third: install the tarball into an empty project and typecheck an import
against it. Source here uses `.ts` specifiers, `tsc` copies them into the
declarations, and the `.ts` files are not shipped — so 0.1.0 went out with types
that resolved to nothing. `build:types` now rewrites them, and only a real
consumer proves it.

Two more worth checking rather than assuming. `npm pack --dry-run` should
list around 31 files — everything under `dist` plus the licence set. If
`dist/test` or `dist/scripts` appear, the declaration build has picked up the
root `tsconfig.json` instead of `tsconfig.build.json`, which also leaves
`dist/index.d.ts` missing so consumers silently get no types. And a version can
never be republished: `npm version` first, then publish.

The build targets Bun (`--target bun`) and the CLI shebang is `#!/usr/bin/env
bun`, so the package requires Bun at runtime — `engines.bun` says so.

## License

[Apache License 2.0](LICENSE) © [ProofOfWork Agency](https://github.com/proofofwork-agency).
See [NOTICE](NOTICE) for trademark and affiliation statements, and
[DISCLAIMER.md](DISCLAIMER.md) for the conditions that accompany use.

Not affiliated with or endorsed by Anthropic, OpenAI, Z.ai, xAI or OpenRouter.
