/**
 * Concurrency limiter with an admission deadline.
 *
 * Subscription backends rate-limit aggressively, so unbounded fan-out from a
 * multi-agent client converts into 429s. Queueing is better than failing, but
 * only up to a point: a request that waits longer than the caller's own timeout
 * is worse than a fast 503, because the caller has already given up and we'd be
 * spending quota on an answer nobody reads.
 */

import { overloaded } from "../errors.ts";

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Limiter {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly admissionTimeoutMs = 60_000,
  ) {}

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(
            overloaded(
              `proxy is at capacity (${this.maxConcurrency} concurrent); ` +
                `request waited ${Math.round(this.admissionTimeoutMs / 1000)}s without a slot`,
            ),
          );
        }, this.admissionTimeoutMs),
      };
      this.queue.push(waiter);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  /**
   * Streaming variant: the slot is held until the caller signals completion,
   * because a streamed response occupies the upstream connection for its whole
   * lifetime, not just until the first byte.
   */
  async acquireManual(): Promise<() => void> {
    await this.acquire();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }
}
