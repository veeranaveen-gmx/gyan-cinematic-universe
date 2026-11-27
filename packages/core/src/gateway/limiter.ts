import { GatewayError } from './errors.js';

export interface LimiterOptions {
  /** Calls in flight at once, per key. */
  concurrency: number;
  /** Calls allowed to wait, per key. Beyond this the caller is told the gateway is busy instead of queuing without bound. */
  maxQueue: number;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (e: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

/** Per-process concurrency limits, one FIFO queue per provider. Protects provider rate limits and the process's sockets. */
export class ConcurrencyLimiter {
  readonly #active = new Map<string, number>();
  readonly #queues = new Map<string, Waiter[]>();
  readonly #opts: LimiterOptions;

  constructor(opts: LimiterOptions) {
    this.#opts = opts;
  }

  acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    const active = this.#active.get(key) ?? 0;
    if (active < this.#opts.concurrency) {
      this.#active.set(key, active + 1);
      return Promise.resolve(this.#releaser(key));
    }
    const queue = this.#queues.get(key) ?? [];
    if (queue.length >= this.#opts.maxQueue) {
      return Promise.reject(new GatewayError('overloaded', 'too many AI calls are waiting; try again shortly'));
    }
    this.#queues.set(key, queue);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const q = this.#queues.get(key);
          const i = q?.indexOf(waiter) ?? -1;
          if (q && i >= 0) q.splice(i, 1);
          reject(signal?.reason as Error);
        },
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      queue.push(waiter);
    });
  }

  inFlight(key: string): number {
    return this.#active.get(key) ?? 0;
  }

  waiting(key: string): number {
    return this.#queues.get(key)?.length ?? 0;
  }

  #releaser(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#queues.get(key)?.shift();
      if (next) {
        // Hand the slot straight to the next waiter; the active count is unchanged.
        next.signal?.removeEventListener('abort', next.onAbort);
        next.resolve(this.#releaser(key));
        return;
      }
      const active = (this.#active.get(key) ?? 1) - 1;
      if (active > 0) this.#active.set(key, active);
      else this.#active.delete(key);
    };
  }
}
