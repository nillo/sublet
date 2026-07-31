---
id: intro
title: What sublet does
sidebar_position: 1
slug: /intro
---

# What sublet does

You pay for Claude Max, a ChatGPT/Codex plan, a z.ai GLM coding plan, Grok Build.
Each is usable only from its own CLI. Everything else you build has to buy the
same models again, metered.

`sublet` puts one endpoint in front of all of them, speaking the dialects apps
already know.

```
your app ──OpenAI ─────┐                    ┌──▶ Claude Max      api.anthropic.com
         ──OpenRouter ─┼──▶ sublet :8788 ───┼──▶ z.ai GLM        api.z.ai
         ──Anthropic ──┘                    ├──▶ Grok Build      cli-chat-proxy.grok.com
                                            ├──▶ Codex/ChatGPT   chatgpt.com
                                            └──▶ OpenRouter      (metered, optional)
```

:::warning Read this before you use it
Coding-plan subscriptions are generally sold for use through the provider's own
client. Using those credentials from another program may fall outside your plan's
terms and can result in rate limiting, suspension or termination of your account.
**You are responsible for your own compliance.**

`sublet` binds to loopback and refuses to expose itself without a token for
exactly that reason. It is not affiliated with or endorsed by any provider, and
is supplied without warranty — see [License and disclaimer](/docs/license).
:::

## One word, three meanings

"OpenRouter" appears here in three unrelated senses, which is a common source of
confusion:

| sense | what it means |
|---|---|
| **a wire format** | the JSON shape of a request. Many apps speak it. |
| **a URL convention** | `/api/v1/chat/completions`. `sublet` imitates it so clients need no code change. |
| **a company** | openrouter.ai, a paid metered service. **Off by default here.** |

When you set `OPENROUTER_BASE_URL=http://127.0.0.1:8788/api/v1`, that variable is
your app's name for "where do I POST." Pointing it at localhost means your app
talks to `sublet`, and `sublet` talks to your subscriptions. openrouter.ai is
contacted only if you set `OPENROUTER_API_KEY` **and** ask for a model your
subscriptions can't serve.

## The design in one line

The **model slug** picks the destination; the **wire format** is just the
language the client happens to speak. That is why Claude Code — an Anthropic
client — can run against your z.ai plan.

Outbound identity is separate from both. Required protocol headers (client
version, OAuth betas) always go out; optional CLI-like User-Agent / originator
emulation is opt-in via `--mask` / `SUBLET_MASK=1`. See
[Configuration](/docs/configuration#client-header-emulation-sublet_mask).

## What makes it non-trivial

Every capability flag in the catalogue was measured against live endpoints rather
than read from documentation, because documentation was wrong in ways that
mattered:

- `temperature` returns HTTP 400 on Opus 5, Sonnet 5 and GPT-5.6 — while
  OpenRouter's own catalogue claims it is supported.
- Anthropic compiles strict JSON schemas into a decoding grammar with an
  undocumented size ceiling. Real schemas exceed it.
- Reasoning tokens share the `max_tokens` budget on every backend, silently, and
  a small budget yields HTTP 200 with empty content.

The [findings page](/docs/findings) has the evidence for each.
