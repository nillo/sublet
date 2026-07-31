/** OpenAI/OpenRouter chat-completions handler. */

import type { IncomingMessage, ServerResponse } from "node:http";
import { availableBackends } from "../auth/store.ts";
import { requireBackend } from "../backends/registry.ts";
import { emptyUsage, type FinishReason, type TokenUsage } from "../backends/types.ts";
import type { ProxyConfig } from "../config.ts";
import { parseJsonObject, readBody, sendJson } from "../http/plumbing.ts";
import { normalizeChatRequest } from "../openai/normalize.ts";
import {
  buildChatResponse,
  chunkFinal,
  chunkOpen,
  chunkText,
  chunkToolCall,
  chunkUsage,
  stripJsonFence,
  type RespondContext,
} from "../openai/respond.ts";
import type { OpenAIChatRequest } from "../openai/types.ts";
import { assertNotCoolingDown } from "../runtime/cooldown.ts";
import { completeWithCooldown, sseWriter, streamWithCooldown } from "../runtime/completion.ts";
import type { Limiter } from "../runtime/limiter.ts";
import type { Logger } from "../runtime/log.ts";

export async function handleChatCompletions(
  config: ProxyConfig,
  limiter: Limiter,
  log: Logger,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req, config.maxBodyBytes);
  const body = parseJsonObject<OpenAIChatRequest>(raw);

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
      substituteUnknownModels: config.substituteUnknownModels,
      headerProvider: Array.isArray(headerProvider) ? headerProvider[0] : headerProvider,
      log,
    });

  const backend = requireBackend(request.model.backend, config.mask);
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
    const result = await completeWithCooldown(limiter, backend, request, log);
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

  const release = await limiter.acquireManual();
  const includeUsage = body.stream_options?.include_usage !== false;
  let finishReason: FinishReason = "stop";
  let usage: TokenUsage = emptyUsage();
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

    for await (const delta of streamWithCooldown(backend, request, log)) {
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
