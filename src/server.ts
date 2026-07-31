/**
 * HTTP surface.
 *
 * Forked from `bounties/openai5.6/src/gateway/server.ts` — the body-cap reader,
 * error envelope, auth check, `clientError` socket handling and promise-wrapped
 * listen are that file's, and they were already right.
 *
 * Routes are served under both `/v1/...` and `/api/v1/...`. OpenAI clients use
 * the former, OpenRouter clients the latter, and supporting both means a caller
 * only ever has to change a base URL.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { assertBindSafety, assertDefaultModel, loadConfig, type ProxyConfig } from "./config.ts";
import { notFound, toProxyError } from "./errors.ts";
import { availableBackends } from "./auth/store.ts";
import { modelsResponse } from "./catalog/pricing.ts";
import { catalogEntries, ensureCatalog } from "./catalog/openrouter-catalog.ts";
import { anthropicModelsResponse } from "./anthropic/respond.ts";
import { discoverCliVersions } from "./backends/mask.ts";
import { BACKEND_IDS, MODELS, providersFor } from "./catalog/models.ts";
import { createLogger } from "./runtime/log.ts";
import { Limiter } from "./runtime/limiter.ts";
import { allCooldowns } from "./runtime/cooldown.ts";
import {
  checkAuth,
  enforceCompletionRequestPolicy,
  hasValidAuth,
} from "./http/security.ts";
import {
  canonicalPath,
  isAnthropicClient,
  sendError,
  sendJson,
} from "./http/plumbing.ts";
import { handleChatCompletions } from "./handlers/openai-chat.ts";
import { handleAnthropicMessages } from "./handlers/anthropic-messages.ts";

// Retain the public test/import surface while keeping orchestration out of the
// HTTP entrypoint.
export {
  completeWithCooldown,
  sseWriter,
  streamWithCooldown,
} from "./runtime/completion.ts";

export interface ProxyHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

// -------------------------------------------------------------------- server

export function createProxyServer(config: ProxyConfig): Server {
  const log = createLogger(config);
  const limiter = new Limiter(config.maxConcurrency);

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = canonicalPath(url.pathname);
        const method = req.method ?? "GET";

        // --- open liveness ----------------------------------------------
        if (method === "GET" && path === "/healthz") {
          return sendJson(res, 200, { status: "ok" });
        }

        // Keyless model pickers still get a catalogue, but a token-protected
        // network bind must not reveal which subscription credentials are
        // present. A matching token upgrades the response to the live view.
        if (method === "GET" && path === "/v1/models") {
          const live = !config.token || hasValidAuth(config, req);
          const available = live
            ? availableBackends()
            : new Set(BACKEND_IDS);
          // Same path, two dialects. Claude Code rejects an OpenRouter-shaped
          // catalogue, so serve whichever the caller speaks.
          // When metered fallback is on, advertise OpenRouter's catalogue too:
          // clients validate a requested model against this list, so a model we
          // would happily serve metered must be discoverable here.
          const metered = live && config.meteredFallback && available.has("openrouter")
            ? catalogEntries()
            : [];
          if (isAnthropicClient(req)) {
            return sendJson(res, 200, anthropicModelsResponse([
              ...MODELS.filter((m) => providersFor(m).some((b) => available.has(b))),
              ...metered,
            ]));
          }
          return sendJson(res, 200, modelsResponse(config.pricingMode, available, metered));
        }

        // Detailed operational state is authenticated on network binds. In
        // tokenless loopback mode `checkAuth` is intentionally a no-op.
        if (method === "GET" && path === "/v1/health") {
          checkAuth(config, req);
          return sendJson(res, 200, {
            status: "ok",
            backends: [...availableBackends()],
            in_flight: limiter.inFlight,
            queued: limiter.queued,
            cooldowns: allCooldowns().map((c) => ({
              backend: c.backend, kind: c.kind,
              seconds_remaining: Math.ceil((c.until - Date.now()) / 1000),
            })),
          });
        }

        if (method === "POST" && path === "/v1/chat/completions") {
          enforceCompletionRequestPolicy(config, req);
          checkAuth(config, req);
          return await handleChatCompletions(config, limiter, log, req, res);
        }

        if (method === "POST" && path === "/v1/messages") {
          enforceCompletionRequestPolicy(config, req);
          checkAuth(config, req);
          return await handleAnthropicMessages(config, limiter, log, req, res);
        }

        // Preserve the existing rule that other non-public routes are not an
        // authentication oracle on token-protected binds.
        checkAuth(config, req);
        throw notFound(`not found: ${method} ${url.pathname}`);
      } catch (error) {
        // Last line of defence. `sendError` touches the socket, and a socket the
        // client already dropped can throw from `writeHead` or `end` — nothing
        // above catches that, the promise rejects unhandled, and Node takes the
        // whole proxy down over one abandoned request. A server holding live
        // credentials must not exit because a client hung up at the wrong moment.
        try {
          sendError(res, toProxyError(error), log, isAnthropicClient(req));
        } catch (fatal) {
          log.error("could not send error response", { detail: String(fatal).slice(0, 200) });
          try { res.destroy(); } catch { /* socket already gone */ }
        }
      }
    })();
  });

  // Malformed requests must not take the process down — it holds live credentials
  // and a crash loop would mean re-reading them on every restart.
  server.on("clientError", (_error, socket) => {
    try { socket.destroy(); } catch { /* best effort */ }
  });

  return server;
}

export function runProxy(overrides: Partial<ProxyConfig> = {}): Promise<ProxyHandle> {
  const config = loadConfig(overrides);
  assertBindSafety(config);
  assertDefaultModel(config);
  // When masking, stamp UA / client-version from the CLIs installed on this
  // machine so we do not ship a stale hardcoded version. Missing CLIs fall
  // back to last measured defaults — discovery never fails startup.
  if (config.mask) discoverCliVersions();
  // Warm the metered catalogue in the background so the first uncatalogued
  // request does not pay the fetch. Failure is non-fatal by design.
  if (config.meteredFallback) void ensureCatalog();
  const server = createProxyServer(config);

  return new Promise((resolve, reject) => {
    const onError = (error: unknown): void => reject(error);
    server.once("error", onError);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", onError);
      const address = server.address() as AddressInfo | null;
      const port = address ? address.port : config.port;
      resolve({
        server,
        host: config.host,
        port,
        url: `http://${config.host}:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
