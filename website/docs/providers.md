---
id: providers
title: Picking a provider
sidebar_position: 4
---

# Picking a provider

Most models are reachable two ways: your flat-fee subscription, or metered
through OpenRouter. **The subscription always wins by default.**

Three ways to pin a route, in precedence order.

## 1. A `provider:model` prefix

```json
{"model": "openrouter:z-ai/glm-5.2"}
{"model": "zai:glm-5.2"}
{"model": "claude:opus"}
```

This outranks the other two deliberately: it is the only channel available to
apps that expose a model textbox and nothing else, which is most of them.

## 2. OpenRouter's `provider` field

Clients already send this, so honouring it is compatibility rather than a bespoke
extension.

```json
{"model": "z-ai/glm-5.2", "provider": {"order": ["openrouter", "zai"]}}
{"model": "z-ai/glm-5.2", "provider": {"only": ["openrouter"]}}
```

`only`, or `allow_fallbacks: false`, makes an unavailable preference an error
instead of falling back.

## 3. The `x-sublet-provider` header

For callers that cannot alter the request body. Accepts a comma-separated
fallback list:

```
x-sublet-provider: zai,openrouter
```

## Provider names

Forgiving on purpose:

| backend | accepted as |
|---|---|
| `claude-max` | `claude`, `anthropic`, `max` |
| `zai` | `z-ai`, `glm`, `zhipu` |
| `grok` | `xai`, `x-ai` |
| `codex` | `chatgpt`, `openai` |
| `openrouter` | `or` |

## Pricing follows the route

The same Sonnet 5 call prices at $3/MTok on the Max route and $2/MTok on
OpenRouter's introductory rate — they are genuinely different bindings, with
different ids and sometimes different capabilities.

Every response says which route ran:

```json
"sublet": {
  "backend": "zai",
  "provider_pinned": true,
  "available_providers": ["zai", "openrouter"]
}
```

## Errors

Asking for a route that does not exist is a **404**
(`model_not_available_on_provider`), not a 400 — the request was well-formed, the
route simply is not there.

```
"anthropic/claude-opus-5" is not available via zai. Available: claude-max, openrouter
```

Unless `only` / `allow_fallbacks: false` is set, an unavailable preference falls
back to the default route instead.
