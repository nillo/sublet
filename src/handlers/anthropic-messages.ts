/** Anthropic Messages handler. */

import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeAnthropicRequest, type AnthropicMessagesRequest } from "../anthropic/ingress.ts";
import {
  AnthropicStreamAssembler,
  buildAnthropicResponse,
  type AnthropicRespondContext,
} from "../anthropic/respond.ts";
import { availableBackends } from "../auth/store.ts";
import { requireBackend } from "../backends/registry.ts";
import { emptyUsage, type FinishReason, type TokenUsage } from "../backends/types.ts";
import type { ProxyConfig } from "../config.ts";
import { parseJsonObject, readBody, sendJson } from "../http/plumbing.ts";
import { assertNotCoolingDown } from "../runtime/cooldown.ts";
import { completeWithCooldown, sseWriter, streamWithCooldown } from "../runtime/completion.ts";
import type { Limiter } from "../runtime/limiter.ts";
import type { Logger } from "../runtime/log.ts";

export async function handleAnthropicMessages(
  config: ProxyConfig,
  limiter: Limiter,
  log: Logger,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req, config.maxBodyBytes);
  const body = parseJsonObject<AnthropicMessagesRequest>(raw);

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
      substituteUnknownModels: config.substituteUnknownModels,
      headerProvider: Array.isArray(headerProvider) ? headerProvider[0] : headerProvider,
      log,
    });

  const backend = requireBackend(request.model.backend, config.mask);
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
    const result = await completeWithCooldown(limiter, backend, request, log);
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
    const send = sseWriter(res);
    await send(assembler.start(emptyUsage()));

    for await (const delta of streamWithCooldown(backend, request, log)) {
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
