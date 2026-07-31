/**
 * Backend registry.
 *
 * Backends are constructed lazily and cached. Lazily because a user with two of
 * the four subscriptions must still be able to start the proxy and use those
 * two — a missing Grok login is not a startup failure, it just means Grok's
 * models are absent from `/v1/models`.
 */

import { getCredential, getFreshCredential } from "../auth/store.ts";
import { notFound } from "../errors.ts";
import { AnthropicBackend } from "./anthropic/client.ts";
import { CodexBackend } from "./codex/client.ts";
import { maskHeaders, openRouterAttributionHeaders } from "./mask.ts";
import { OpenAICompatibleBackend } from "./openai-compatible.ts";
import type { Backend, BackendId } from "./types.ts";

function build(id: BackendId, maskEnabled: boolean): Backend {
  switch (id) {
    case "claude-max":
      return new AnthropicBackend(maskEnabled);

    case "codex":
      return new CodexBackend(maskEnabled);

    case "zai":
      return new OpenAICompatibleBackend({
        id: "zai",
        label: "z.ai",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
        auth: async () => {
          const credential = await getFreshCredential("zai");
          return {
            token: credential.token,
            headers: { ...maskHeaders("zai", maskEnabled), ...credential.headers },
          };
        },
        healthModel: "glm-5.2",
      });

    case "grok":
      return new OpenAICompatibleBackend({
        id: "grok",
        label: "Grok",
        baseUrl: "https://cli-chat-proxy.grok.com/v1",
        auth: async () => {
          const credential = await getFreshCredential("grok");
          return {
            token: credential.token,
            headers: { ...maskHeaders("grok", maskEnabled), ...credential.headers },
          };
        },
        healthModel: "grok-4.5",
      });

    case "openrouter":
      return new OpenAICompatibleBackend({
        id: "openrouter",
        label: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        auth: async () => {
          const credential = await getFreshCredential("openrouter");
          return {
            token: credential.token,
            // OpenRouter is an official metered API: retain honest attribution
            // regardless of subscription-backend header emulation.
            headers: {
              ...openRouterAttributionHeaders(),
              ...maskHeaders("openrouter", maskEnabled),
              ...credential.headers,
            },
          };
        },
        healthModel: "openai/gpt-5.5",
      });
  }
}

const cache = new Map<string, Backend>();

export function getBackend(id: BackendId, maskEnabled = false): Backend {
  const key = `${id}:${maskEnabled ? "mask" : "required"}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const backend = build(id, maskEnabled);
  cache.set(key, backend);
  return backend;
}

export function requireBackend(id: BackendId, maskEnabled = false): Backend {
  try {
    // Resolving the credential here turns a missing login into a clear 404 at
    // request time rather than an opaque failure deeper in the call.
    getCredential(id);
  } catch (error) {
    throw notFound(
      `backend "${id}" is not configured: ${(error as Error).message}`,
      "backend_unavailable",
    );
  }
  return getBackend(id, maskEnabled);
}

export function resetBackendCache(): void {
  cache.clear();
}
