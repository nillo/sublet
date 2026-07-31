---
id: quickstart
title: Quick start
sidebar_position: 2
---

# Quick start

## Requirements

[Bun](https://bun.sh) 1.1+, and at least one of the four coding-plan CLIs already
logged in.

## Install and run

From the private package registry, once your `~/.npmrc` carries a GitHub token
with `read:packages`:

```bash
echo "@proofofwork-agency:registry=https://npm.pkg.github.com" >> ~/.npmrc
bun add @proofofwork-agency/sublet
bunx sublet doctor    # check every credential, probe every backend
bunx sublet serve     # 127.0.0.1:8788
```

Or from a checkout:

```bash
git clone https://github.com/proofofwork-agency/sublet.git
cd sublet
bun install
bun run doctor
bun run serve
```

There is nothing to configure. `sublet` reads the credentials your CLIs already
wrote — **read-only, and never written back**.

Required protocol headers (Grok client-version, Anthropic OAuth betas, Codex
Responses beta) go out automatically. Optional CLI-like identity headers are
**off by default**; enable with `--mask` or `SUBLET_MASK=1` when you want
User-Agent / originator emulation. See
[Configuration → Client header emulation](/docs/configuration#client-header-emulation-sublet_mask).

## After you re-login to a CLI

Nothing to restart. The proxy keeps its own refreshed copy of each credential,
and that copy can be unexpired and still belong to a token family the provider
revoked when you logged in again — nothing local distinguishes the two. Only the
upstream knows, and it says so with a 401.

So expect **one** 401 from that backend, then recovery: the rejected copy is
dropped and the next request uses what your CLI just wrote. A capability sweep
shows this as a single failing cell that passes on a re-run.

`doctor --renew` is the one command that does *not* heal it for free — it redeems
a refresh token to prove renewal works, and both providers invalidate a token on
redemption. Plain `doctor` reports without spending anything.

## Reading `doctor`

`doctor` is the command to reach for whenever something is wrong:

```
credentials
  ok   claude-max   ~/.claude/.headless-setup-token
  ok   zai          ~/.local/share/opencode/auth.json → zai-coding-plan
  ok   grok         ~/.grok/auth.json          expires in 359 min
  ok   codex        ~/.codex/auth.json         expires in 7198 min

token renewal
  n/a  claude-max   long-lived credential, no refresh needed
  ok   grok         refresh works (new token valid ~6h)
  ok   codex        refresh works (new token valid ~240h)

live backend probes
  ok   claude-max     724ms  ok ("OK")
  ok   zai           9801ms  ok ("OK")
  ok   grok          2056ms  ok ("OK")
  ok   codex         1143ms  ok (sse 5557B)
```

The **token renewal** section exists because a valid access token with a dead
refresh token is the failure that bites hours into an overnight run — expiry
alone reports "healthy" right up until it isn't.

## Point an app at it

```bash
OPENAI_BASE_URL=http://127.0.0.1:8788/v1            # OpenAI clients
OPENROUTER_BASE_URL=http://127.0.0.1:8788/api/v1    # OpenRouter clients
ANTHROPIC_BASE_URL=http://127.0.0.1:8788            # Claude Code, Cline, OpenCode
```

Most clients also want an API key. Send anything — it is ignored unless you set
`SUBLET_TOKEN`.

```bash
curl http://127.0.0.1:8788/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"opus","messages":[{"role":"user","content":"hi"}]}'
```

## Commands

| command | does |
|---|---|
| `bun run serve` | start the proxy (`--mask` for CLI-like headers) |
| `bun run doctor` | credential status, renewal health, live backend probes |
| `bunx sublet doctor --mask` | also prints CLI versions + emulated header surface |
| `bun run models` | catalogue with prices, capabilities and routes |
| `bun run matrix` | live: every model × route × chat/stream/tools/schema |
| `bun run check` | typecheck + 231 tests, no network |
| `bun run build` | produce `dist/cli.js` |

## Credentials

| backend | read from | if missing |
|---|---|---|
| `claude-max` | `~/.claude/.headless-setup-token`, else `~/.claude/.credentials.json` | `claude setup-token > ~/.claude/.headless-setup-token` |
| `zai` | `~/.local/share/opencode/auth.json` → `zai-coding-plan` | `opencode auth login` |
| `grok` | `~/.grok/auth.json` | `grok login --device-auth` |
| `codex` | `~/.codex/auth.json` | `codex login` |
| `openrouter` | `$OPENROUTER_API_KEY` | optional metered fallback |

A missing credential is not a startup failure — that backend's models are simply
absent from `/v1/models`.

## Staying up overnight

Grok's access token lasts about six hours and Codex's about ten days. Both are
refreshed in the background at expiry-minus-five-minutes. Concurrent requests
share one refresh in-process, while a cross-process lock covers the complete
re-read → refresh → persist cycle. Refreshed tokens are written to
`~/.config/sublet/credentials.json` (mode 0600, atomic) — **never** back into the
CLI's own file, because refresh tokens rotate and racing the CLI is how you get
logged out of your own tooling.

Rate-limit and quota cooldowns are persisted to `~/.config/sublet/cooldown.json`
and honoured across restarts. Without that, a restart walks straight back into an
exhausted window — and some providers extend the window on repeated violation.
