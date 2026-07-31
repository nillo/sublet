<div align="center">

# sublet

**Sublet your AI coding-plan subscriptions to your own apps.**

One local endpoint speaking OpenAI, OpenRouter and Anthropic - backed by the
subscriptions you already pay for.

[**Documentation**](https://proofofwork-agency.github.io/sublet/) ·
[Quick start](https://proofofwork-agency.github.io/sublet/docs/quickstart) ·
[Findings](https://proofofwork-agency.github.io/sublet/docs/findings) ·
[Changelog](https://proofofwork-agency.github.io/sublet/docs/changelog)

[![docs](https://img.shields.io/badge/docs-github.io-1f6feb)](https://proofofwork-agency.github.io/sublet/)
[![tests](https://img.shields.io/badge/tests-231%20passing-2ea043)](#development)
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

> **v0.3.0:** localhost CSRF/DNS-rebinding protection, unknown-model 400s by
> default, cross-process credential refresh locking, authenticated operational
> health, rotating JSONL logs, opt-in CLI-like header emulation (`--mask`), and a
> hardened release pipeline. See the [changelog](CHANGELOG.md).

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

Requests walk a strict ladder:

| # | condition | result |
|---|---|---|
| 1 | model is in the catalogue | **your subscription** — free |
| 2 | unknown, `OPENROUTER_API_KEY` set | **metered via OpenRouter**, real prices |
| 3 | unknown, no OpenRouter route | **400** — no model is silently changed |

An omitted `model` still uses `SUBLET_DEFAULT_MODEL`. Replacing an explicitly
unknown model is an opt-in compatibility mode:

```bash
SUBLET_MODEL_SUBSTITUTION=1 bun run serve
```

When enabled, substitution remains visible:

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
| `GET /v1/models` | Content-negotiated. Static catalogue publicly; live credential view locally or with a valid token. |
| `GET /healthz` | Public liveness only: `{"status":"ok"}` |
| `GET /v1/health` | Authenticated operational state: backends, concurrency and cooldowns |

Completion POSTs require `Content-Type: application/json`. In tokenless loopback
mode, `Host` must resolve to the configured localhost listener and browser
requests carrying `Origin` or `Sec-Fetch-Site` are rejected. This prevents a web
page from spending local subscription quota through localhost CSRF or DNS
rebinding.

## Configuration

| env | flag | default |
|---|---|---|
| `SUBLET_HOST` / `SUBLET_PORT` | `--host` / `--port` | `127.0.0.1` / `8788` |
| `SUBLET_TOKEN` | `--token` | none — required to bind a public interface |
| `SUBLET_PRICING` | `--pricing` | `list` (or `zero`) |
| `SUBLET_DEFAULT_MODEL` | — | `anthropic/claude-haiku-4.5` |
| `SUBLET_MODEL_SUBSTITUTION` | `--substitute-unknown` | off (`1` enables unknown-model substitution) |
| `SUBLET_METERED_FALLBACK` | — | on (`0` = subscription-only) |
| `SUBLET_MAX_CONCURRENCY` | `--concurrency` | `4` |
| `SUBLET_LOG` | `--log` | `info` |
| `SUBLET_LOG_FILE` | `--log-file` | none; enables owner-only rotating JSONL |
| `SUBLET_LOG_MAX_BYTES` / `SUBLET_LOG_KEEP` | `--log-max-bytes` / `--log-keep` | `10485760` / `3` |
| `SUBLET_MASK` | `--mask` / `--no-mask` | off — opt-in CLI-like header emulation |

Binding a non-loopback address without `SUBLET_TOKEN` is a **startup error**, not
a warning: the process holds live subscription credentials.

### Client header emulation (`--mask`)

Subscription backends are picky about more than the bearer token. Some refuse
calls without a protocol beta flag or a minimum client-version header. Others
tolerate bare requests but behave better when the proxy looks closer to their
CLI.

All of that lives in one place: [`src/backends/mask.ts`](src/backends/mask.ts)
(`PROVIDER_MASKS`). There are two layers per backend:

| layer | when | purpose |
|---|---|---|
| **required** | always | Protocol / version headers the upstream rejects without. Sent with mask off. |
| **mask** | only with `--mask` / `SUBLET_MASK=1` | Best-effort CLI-like identity (User-Agent, originator, stainless, session ids, fuller betas). |

```bash
bunx sublet serve              # required headers only; no CLI probes
bunx sublet serve --mask       # opt-in CLI-like headers + one-shot version probes
SUBLET_MASK=1 bunx sublet serve
bunx sublet doctor --mask      # print discovered CLI versions + header surface
```

**This changes HTTP headers only.** It does not reproduce a CLI's TLS stack,
compression, request body, timing or session lifecycle. Treat it as header
compatibility, not an anti-detection or terms-compliance guarantee. Default is
**off** so upgrades never silently change the identity presented upstream.

#### Version discovery

With mask **on**, `serve` / `doctor` run each local CLI once at startup and
cache the result. That string is substituted into header templates
(`${version}`, plus platform tokens like `${arch}`). Missing binaries fall back
to last measured defaults — not an error.

| tool | command | feeds |
|---|---|---|
| Claude Code | `claude --version` | `claude-max` User-Agent |
| Codex | `codex --version` | `codex` User-Agent / `version` |
| Grok | `grok --version` | `grok` `x-grok-client-version` + User-Agent |
| OpenCode | `opencode --version` | `zai` User-Agent |

Doctor prints the source of each version (`from local CLI`, `fallback`, or
`pinned`). Serve's banner shows e.g. `mask=on (claude=2.1.220 codex=0.146.0 …)`
or `mask=off (required headers only)`.

#### Headers by backend

Authorization and `content-type` stay in the backend clients. Everything below
is what `maskHeaders()` merges on top.

| backend | always sent (required) | when mask is on |
|---|---|---|
| **claude-max** | `anthropic-version: 2023-06-01`; OAuth / Claude Code `anthropic-beta` set; Claude Code **system prefix** on the first system block | Versioned `user-agent` (`claude-cli/${version} …`), `x-app: cli`, fuller beta union, stainless headers (`x-stainless-*`), `anthropic-dangerous-direct-browser-access` |
| **codex** | `OpenAI-Beta: responses=experimental`; `accept: text/event-stream`; credential also carries `chatgpt-account-id` | `originator: codex_exec`, versioned User-Agent, `version`, `x-codex-beta-features`, process-stable `session-id` / `thread-id` / `x-client-request-id` |
| **grok** | versioned `x-grok-client-version` (426 without it) | `grok-shell` User-Agent, `x-grok-client-identifier`, `x-grok-client-mode: headless`, `x-authenticateresponse` |
| **zai** | — | OpenCode-shaped User-Agent + `originator: opencode` |
| **openrouter** | honest Sublet attribution (`HTTP-Referer`, `X-Title: sublet`) | no optional emulation — metered API keeps real attribution |

Notes that bite in practice:

- **Grok required version is not optional.** Mask off still sends
  `x-grok-client-version` (from cache/fallback). Mask on additionally probes
  `grok --version` so the value tracks your install.
- **Claude Max system prefix is always applied** when defined (`You are Claude
  Code…`). Subscription OAuth expects that shape; it is not gated on `--mask`.
- **Anthropic betas are unioned**, not replaced, when both required and mask
  lists are present — so turning mask on does not drop tool-streaming flags.
- **Codex does not send** `x-openai-internal-codex-responses-lite` alone; the
  real CLI only pairs that with a full `reasoning.context=all_turns` body, and
  the header alone 400s.
- **OpenRouter is never spoofed.** Optional mask is empty for that backend.

Profiles are sourced from live CLI captures (`scripts/capture-cli-headers.ts`,
`artifacts/cli-header-capture.json`). Re-run the capture script when upstreams
start rejecting headers again.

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

Set `SUBLET_LOG_FILE=~/.config/sublet/proxy.jsonl` for durable, owner-only JSONL
records. Files are mode 0600, rotate before the configured byte ceiling and
retain three generations by default. `sublet doctor` then reports last-24-hour
counts by status, error code, route failure and cooldown backend without
printing messages, model names or request ids.

## Development

```bash
bun run check     # typecheck + 231 tests, no network
bun run matrix    # live: every model × route × capability
bun run evidence:check    # fixture hashes + route references
bun run evidence:release  # also requires evidence newer than 30 days
bun run probe     # capability probe (spends a little quota)
bun run doctor --renew   # also redeems each refresh token — see below
```

Tests are keyless and contact no upstream.

The 2026-07-31 live matrix exercised all 18 configured model/provider routes:
15 were fully green, with 58 capability checks passing. The remaining three
were the direct Claude Max routes, all blocked by the account's accepted
`insufficient_quota` cooldown; the same Claude models passed every declared
capability through OpenRouter. See the [full verification note](CHANGELOG.md).

`doctor` does not redeem refresh tokens by default. Both providers invalidate
one on use, so a check that redeems is a check that spends — run it often
enough and it exhausts the chain it is reporting on. `--renew` opts into the
conclusive test.

### Releasing

Tagging `v*` runs the full self-hosted provider matrix, keyless checks, evidence
freshness, one package build, an empty-consumer install, CycloneDX SBOM,
checksums and provenance before publishing that exact tarball. The weekly
self-hosted canary tests up to three models per provider; manual canaries can run
the full matrix. Provider credentials remain on the self-hosted runner.

`bun run release:check` performs the local, non-publishing half of the gate.
Publishing goes to the org's private registry and needs `write:packages`.

The build targets Bun (`--target bun`) and the CLI shebang is `#!/usr/bin/env
bun`, so the package requires Bun at runtime — `engines.bun` says so.

## License

[Apache License 2.0](LICENSE) © [ProofOfWork Agency](https://github.com/proofofwork-agency).
See [NOTICE](NOTICE) for trademark and affiliation statements, and
[DISCLAIMER.md](DISCLAIMER.md) for the conditions that accompany use.

Not affiliated with or endorsed by Anthropic, OpenAI, Z.ai, xAI or OpenRouter.
