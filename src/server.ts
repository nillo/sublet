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

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { assertBindSafety, assertDefaultModel, loadConfig, type ProxyConfig } from "./config.ts";
import { ProxyError, badRequest, notFound, payloadTooLarge, toProxyError, unauthorized } from "./errors.ts";
import { availableBackends } from "./auth/store.ts";
import { modelsResponse } from "./catalog/pricing.ts";
import { catalogEntries, ensureCatalog } from "./catalog/openrouter-catalog.ts";
import { requireBackend } from "./backends/registry.ts";
import { normalizeChatRequest } from "./openai/normalize.ts";
import {
  buildChatResponse, chunkFinal, chunkOpen, chunkText, chunkToolCall, chunkUsage,
  stripJsonFence, type RespondContext,
} from "./openai/respond.ts";
import { normalizeAnthropicRequest, type AnthropicMessagesRequest } from "./anthropic/ingress.ts";
import {
  AnthropicStreamAssembler, anthropicErrorEnvelope, anthropicErrorType,
  anthropicModelsResponse, buildAnthropicResponse, type AnthropicRespondContext,
} from "./anthropic/respond.ts";
import { MODELS } from "./catalog/models.ts";
import { providersFor } from "./catalog/models.ts";
import { createLogger, type Logger } from "./runtime/log.ts";
import { Limiter } from "./runtime/limiter.ts";
import { allCooldowns, assertNotCoolingDown, clearCooldown, noteFailure } from "./runtime/cooldown.ts";
import type { OpenAIChatRequest } from "./openai/types.ts";
import {
  emptyUsage,
  type Backend,
  type CompletionDelta,
  type CompletionRequest,
  type CompletionResult,
  type FinishReason,
  type TokenUsage,
} from "./backends/types.ts";

export interface ProxyHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

// ------------------------------------------------------------------ plumbing

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, error: ProxyError, log: Logger, anthropic = false): void {
  if (res.headersSent) {
    // Mid-stream failure: the status line is already gone, so surface the error
    // inside the stream rather than silently truncating it.
    try {
      if (anthropic) {
        // Anthropic streams carry a typed `error` event, not an OpenAI envelope
        // followed by [DONE].
        const payload = { type: "error", error: { type: anthropicErrorType(error.status), message: error.message } };
        res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify(error.toEnvelope())}\n\n`);
        res.write("data: [DONE]\n\n");
      }
    } catch { /* connection already gone */ }
    return void res.end();
  }
  const headers: Record<string, string> = {};
  // Integer seconds — some clients parse this strictly and a float breaks them.
  if (error.retryAfterSeconds != null) headers["retry-after"] = String(Math.ceil(error.retryAfterSeconds));
  // The request body was truncated mid-upload, so the connection cannot be
  // reused for a follow-up request on this socket.
  if (error.code === "payload_too_large") headers["connection"] = "close";
  log[error.status >= 500 ? "error" : "info"]("request failed", {
    status: error.status, code: error.code, message: error.message,
  });
  sendJson(
    res,
    error.status,
    anthropic ? anthropicErrorEnvelope(anthropicErrorType(error.status), error.message) : error.toEnvelope(),
    headers,
  );
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        // Pause rather than destroy: destroying the socket here races the 413
        // response and the client sees an ECONNRESET instead of a status it can
        // act on. `Connection: close` on the error response ends the socket
        // once the reply has actually been flushed.
        req.pause();
        reject(payloadTooLarge(`request body exceeds the ${maxBytes}-byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/** Constant-time compare so the token can't be recovered by timing the endpoint. */
function tokenMatches(expected: string, provided: string): boolean {
  if (expected.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  return diff === 0;
}

function checkAuth(config: ProxyConfig, req: IncomingMessage): void {
  if (!config.token) return;
  // Anthropic clients authenticate with `x-api-key`; OpenAI clients with a
  // bearer token. Accept either, or a caller can only use half the surface.
  const authorization = req.headers.authorization;
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  const apiKey = req.headers["x-api-key"];
  const provided = bearer || (typeof apiKey === "string" ? apiKey : "");
  if (!provided || !tokenMatches(config.token, provided)) {
    throw unauthorized("missing or invalid credential (Authorization: Bearer … or x-api-key)");
  }
}

/**
 * Is this an Anthropic-dialect client?
 *
 * `anthropic-version` is required by Anthropic's own API and sent by every real
 * client, which makes it a reliable discriminator on the shared `/v1/models`
 * path — Claude Code rejects an OpenRouter-shaped catalogue.
 */
function isAnthropicClient(req: IncomingMessage): boolean {
  return req.headers["anthropic-version"] !== undefined || req.headers["x-api-key"] !== undefined;
}

function parseJsonBody(raw: string): OpenAIChatRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("request body is not valid JSON", "invalid_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("request body must be a JSON object", "invalid_body");
  }
  return parsed as OpenAIChatRequest;
}

/** Strip the optional `/api` prefix so both dialects hit the same handlers. */
function canonicalPath(pathname: string): string {
  return pathname.startsWith("/api/v1/") ? pathname.slice(4) : pathname;
}

// ------------------------------------------------- shared backend orchestration

/**
 * Cooldown bookkeeping around a backend call.
 *
 * These two functions exist so the bookkeeping is written once. It used to be
 * inlined per handler, and the streaming branches were simply missing it: a 429
 * mid-stream was never remembered and a clean stream never cleared an earlier
 * one, so the persisted cooldowns did nothing for streaming clients — which is
 * most agent clients. Two handlers × two branches is four places to forget, and
 * four was two too many.
 */
export function completeWithCooldown(
  limiter: Limiter,
  backend: Backend,
  request: CompletionRequest,
): Promise<CompletionResult> {
  return limiter.run(() => backend.complete(request)).then(
    (value) => { clearCooldown(backend.id); return value; },
    (error: unknown) => { if (error instanceof ProxyError) noteFailure(backend.id, error); throw error; },
  );
}

export async function* streamWithCooldown(
  backend: Backend,
  request: CompletionRequest,
): AsyncIterable<CompletionDelta> {
  try {
    yield* backend.stream(request);
  } catch (error) {
    if (error instanceof ProxyError) noteFailure(backend.id, error);
    throw error;
  }
  // Only a stream that ran to completion counts as the backend being healthy.
  clearCooldown(backend.id);
}

/**
 * Write an SSE frame, waiting for the socket to drain when it is full.
 *
 * `res.write` returning false means Node has buffered the chunk in memory
 * because the client is not reading fast enough. Ignoring that lets a slow
 * reader grow the buffer without bound while an upstream streams at full speed.
 */
export function sseWriter(res: ServerResponse): (chunk: string) => Promise<void> {
  return (chunk: string) =>
    res.write(chunk)
      ? Promise.resolve()
      : new Promise<void>((resolve) => res.once("drain", resolve));
}

// ------------------------------------------------------------------ handlers

async function handleChatCompletions(
  config: ProxyConfig,
  limiter: Limiter,
  log: Logger,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req, config.maxBodyBytes);
  const body = parseJsonBody(raw);

  // Propagate client disconnects so an abandoned request stops burning quota.
  const controller = new AbortController();
  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  const requestId = `chatcmpl-${crypto.randomUUID()}`;
  const headerProvider = req.headers["x-sublet-provider"];
  const { request, droppedParams, adjustedMaxTokens, pinnedProvider, availableProviders, substitutedFor } =
    normalizeChatRequest(body, {
      requestId,
      signal: controller.signal,
      reasoningBudgetGuard: config.reasoningBudgetGuard,
      meteredFallback: config.meteredFallback,
      meteredAvailable: availableBackends().has("openrouter"),
      defaultModel: config.defaultModel,
      headerProvider: Array.isArray(headerProvider) ? headerProvider[0] : headerProvider,
      log,
    });

  const backend = requireBackend(request.model.backend);
  // Fail locally inside a known cooldown rather than spending a round trip to
  // be told the same thing — and so a restart cannot forget an exhausted window.
  assertNotCoolingDown(backend.id, backend.label);
  const context: RespondContext = {
    id: requestId,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
    pricingMode: config.pricingMode,
    droppedParams,
    adjustedMaxTokens,
    pinnedProvider,
    availableProviders,
    substitutedFor,
  };

  log.info("request", {
    model: request.model.id,
    backend: backend.id,
    stream: request.stream,
    max_tokens: request.maxTokens,
    ...(droppedParams.length > 0 ? { dropped: droppedParams.join(",") } : {}),
  });

  if (!request.stream) {
    const result = await completeWithCooldown(limiter, backend, request);
    log.info("response", {
      model: request.model.id,
      finish: result.finishReason,
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      cached: result.usage.cachedTokens,
      mode: result.structuredOutputMode,
    });
    return sendJson(res, 200, buildChatResponse(result, context));
  }

  // ---- streaming ---------------------------------------------------------
  const release = await limiter.acquireManual();
  const includeUsage = body.stream_options?.include_usage !== false;
  let finishReason: FinishReason = "stop";
  let usage: TokenUsage = emptyUsage();
  // Buffer text when JSON was requested, so a fenced reply from an advisory
  // backend can still be unwrapped before the client sees it.
  const wantsJson = request.responseFormat != null && request.responseFormat.type !== "text";
  let buffered = "";

  try {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = sseWriter(res);
    const write = (chunk: unknown): Promise<void> => send(`data: ${JSON.stringify(chunk)}\n\n`);
    await write(chunkOpen(context));

    for await (const delta of streamWithCooldown(backend, request)) {
      switch (delta.type) {
        case "text":
          if (wantsJson) buffered += delta.text;
          else await write(chunkText(context, delta.text));
          break;
        case "tool_call":
          await write(chunkToolCall(context, delta.index, delta.id, delta.name, delta.argumentsDelta));
          break;
        case "finish":
          finishReason = delta.finishReason;
          usage = delta.usage;
          break;
      }
    }
    if (wantsJson && buffered) await write(chunkText(context, stripJsonFence(buffered)));
    await write(chunkFinal(context, finishReason));
    // Usage rides in its own trailing chunk with empty `choices`, which is where
    // clients written against OpenAI's spec look for it.
    if (includeUsage) await write(chunkUsage(context, usage));
    await send("data: [DONE]\n\n");
    res.end();
    log.info("stream complete", {
      model: request.model.id, finish: finishReason,
      prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
    });
  } finally {
    release();
  }
}


async function handleAnthropicMessages(
  config: ProxyConfig,
  limiter: Limiter,
  log: Logger,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req, config.maxBodyBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("request body is not valid JSON", "invalid_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("request body must be a JSON object", "invalid_body");
  }
  const body = parsed as AnthropicMessagesRequest;

  const controller = new AbortController();
  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  const requestId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  const headerProvider = req.headers["x-sublet-provider"];
  const { request, droppedParams, adjustedMaxTokens, pinnedProvider, availableProviders, substitutedFor } =
    normalizeAnthropicRequest(body, {
      requestId,
      signal: controller.signal,
      reasoningBudgetGuard: config.reasoningBudgetGuard,
      meteredFallback: config.meteredFallback,
      meteredAvailable: availableBackends().has("openrouter"),
      defaultModel: config.defaultModel,
      headerProvider: Array.isArray(headerProvider) ? headerProvider[0] : headerProvider,
      log,
    });

  const backend = requireBackend(request.model.backend);
  // Fail locally inside a known cooldown rather than spending a round trip to
  // be told the same thing — and so a restart cannot forget an exhausted window.
  assertNotCoolingDown(backend.id, backend.label);
  const context: AnthropicRespondContext = {
    id: requestId,
    model: request.model,
    droppedParams,
    adjustedMaxTokens,
    pinnedProvider,
    availableProviders,
    substitutedFor,
  };

  log.info("request (anthropic)", {
    model: request.model.id, backend: backend.id,
    stream: request.stream, max_tokens: request.maxTokens,
    ...(droppedParams.length > 0 ? { dropped: droppedParams.join(",") } : {}),
  });

  if (!request.stream) {
    const result = await completeWithCooldown(limiter, backend, request);
    log.info("response (anthropic)", {
      model: request.model.id, finish: result.finishReason,
      prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens,
    });
    return sendJson(res, 200, buildAnthropicResponse(result, context));
  }

  const release = await limiter.acquireManual();
  const assembler = new AnthropicStreamAssembler(context);
  let finishReason: FinishReason = "stop";
  let usage: TokenUsage = emptyUsage();

  try {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    // message_start must precede any content, and carries the input token count
    // — which we only learn from the backend's first usage report, so send an
    // empty one now and correct the output count in message_delta.
    const send = sseWriter(res);
    await send(assembler.start(emptyUsage()));

    for await (const delta of streamWithCooldown(backend, request)) {
      switch (delta.type) {
        case "text":
          await send(assembler.text(delta.text));
          break;
        case "tool_call":
          await send(assembler.toolCall(delta.index, delta.id, delta.name, delta.argumentsDelta));
          break;
        case "finish":
          finishReason = delta.finishReason;
          usage = delta.usage;
          break;
      }
    }
    await send(assembler.finish(finishReason, usage));
    res.end();
    log.info("stream complete (anthropic)", {
      model: request.model.id, finish: finishReason, completion_tokens: usage.completionTokens,
    });
  } finally {
    release();
  }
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

        // --- open routes (no auth) -------------------------------------
        if (method === "GET" && path === "/healthz") {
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

        // `/v1/models` is deliberately unauthenticated. Clients fetch it before
        // they have a key configured, and at least one real consumer sends no
        // Authorization header at all — gating it turns "list the models" into
        // a hard failure that blocks the app from starting. It exposes only the
        // public catalogue and list prices.
        if (method === "GET" && path === "/v1/models") {
          const available = availableBackends();
          // Same path, two dialects. Claude Code rejects an OpenRouter-shaped
          // catalogue, so serve whichever the caller speaks.
          // When metered fallback is on, advertise OpenRouter's catalogue too:
          // clients validate a requested model against this list, so a model we
          // would happily serve metered must be discoverable here.
          const metered = config.meteredFallback && available.has("openrouter")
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

        // --- authenticated routes --------------------------------------
        checkAuth(config, req);

        if (method === "POST" && path === "/v1/chat/completions") {
          return await handleChatCompletions(config, limiter, log, req, res);
        }

        if (method === "POST" && path === "/v1/messages") {
          return await handleAnthropicMessages(config, limiter, log, req, res);
        }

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
