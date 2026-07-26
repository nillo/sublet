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
import { OpenAICompatibleBackend } from "./openai-compatible.ts";
import type { Backend, BackendId } from "./types.ts";

/**
 * Grok Build rejects any request without a client-version header:
 *   426 "Your Grok CLI version (none) is outdated."
 * Measured: the version header alone is sufficient; the identifier/mode/surface
 * headers the CLI also sends are optional. Bump this when Grok raises its floor.
 */
const GROK_CLIENT_VERSION = "0.2.112";

function build(id: BackendId): Backend {
  switch (id) {
    case "claude-max":
      return new AnthropicBackend();

    case "codex":
      return new CodexBackend();

    case "zai":
      return new OpenAICompatibleBackend({
        id: "zai",
        label: "z.ai",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
        auth: async () => {
          const credential = await getFreshCredential("zai");
          return { token: credential.token, headers: credential.headers };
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
          return { token: credential.token, headers: credential.headers };
        },
        staticHeaders: { "x-grok-client-version": GROK_CLIENT_VERSION },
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
            headers: {
              ...credential.headers,
              // OpenRouter attribution headers. Optional, but they keep usage
              // attributable in the dashboard.
              "HTTP-Referer": "https://github.com/proofofwork-agency/sublet",
              "X-Title": "sublet",
            },
          };
        },
        healthModel: "openai/gpt-5.5",
      });
  }
}

const cache = new Map<BackendId, Backend>();

export function getBackend(id: BackendId): Backend {
  const existing = cache.get(id);
  if (existing) return existing;
  const backend = build(id);
  cache.set(id, backend);
  return backend;
}

export function requireBackend(id: BackendId): Backend {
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
  return getBackend(id);
}

export function resetBackendCache(): void {
  cache.clear();
}
