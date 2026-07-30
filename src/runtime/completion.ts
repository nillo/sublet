/** Shared concurrency, cooldown and SSE backpressure behaviour for handlers. */

import type { ServerResponse } from "node:http";
import { ProxyError } from "../errors.ts";
import type {
  Backend,
  CompletionDelta,
  CompletionRequest,
  CompletionResult,
} from "../backends/types.ts";
import { clearCooldown, noteFailure } from "./cooldown.ts";
import type { Limiter } from "./limiter.ts";
import type { Logger } from "./log.ts";

function recordFailure(backend: Backend, error: unknown, log?: Logger): void {
  if (!(error instanceof ProxyError)) return;
  noteFailure(backend.id, error);
  if ((error.status === 402 || error.status === 429) && log) {
    log.info("cooldown set", {
      backend: backend.id,
      status: error.status,
      code: error.code,
      seconds: error.retryAfterSeconds ?? 3600,
    });
  }
}

export function completeWithCooldown(
  limiter: Limiter,
  backend: Backend,
  request: CompletionRequest,
  log?: Logger,
): Promise<CompletionResult> {
  return limiter.run(() => backend.complete(request)).then(
    (value) => { clearCooldown(backend.id); return value; },
    (error: unknown) => { recordFailure(backend, error, log); throw error; },
  );
}

export async function* streamWithCooldown(
  backend: Backend,
  request: CompletionRequest,
  log?: Logger,
): AsyncIterable<CompletionDelta> {
  try {
    yield* backend.stream(request);
  } catch (error) {
    recordFailure(backend, error, log);
    throw error;
  }
  clearCooldown(backend.id);
}

/** Write one SSE frame and wait when the client socket applies backpressure. */
export function sseWriter(res: ServerResponse): (chunk: string) => Promise<void> {
  return (chunk: string) =>
    res.write(chunk)
      ? Promise.resolve()
      : new Promise<void>((resolve) => res.once("drain", resolve));
}
