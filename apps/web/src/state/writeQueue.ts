import { newIdempotencyKey } from '../api/client';
import { ApiError } from '../api/problem';

export type SaveState = 'idle' | 'saving' | 'error';

export interface QueueSnapshot {
  state: SaveState;
  /** Writes waiting or running. */
  pending: number;
  /** Epoch ms of the last write the server confirmed. */
  lastSavedAt: number | null;
  /** The transient failure that paused the queue; cleared by `retry()`. */
  error: ApiError | null;
  /** What the head write is, for the pill and the error message, e.g. "your answer". */
  label: string | null;
}

export interface WriteContext {
  /** Stable for this logical write across retries, so the server applies it once. */
  idempotencyKey: string;
  signal: AbortSignal;
}

export interface WriteJob<T> {
  label: string;
  run: (ctx: WriteContext) => Promise<T>;
  /** A newer write with the same key replaces a queued one that hasn't started (e.g. typing a title). */
  coalesceKey?: string;
}

interface Waiter {
  resolve: (value: never) => void;
  reject: (reason: unknown) => void;
}

interface Entry {
  job: WriteJob<unknown>;
  key: string;
  waiters: Waiter[];
}

export interface WriteQueueOptions {
  /** Which failures keep the write queued for a retry; everything else is handed back to the caller. */
  isTransient?: (e: unknown) => boolean;
  now?: () => number;
  newKey?: () => string;
}

const defaultTransient = (e: unknown) => !(e instanceof ApiError) || e.transient;

/**
 * The autosave contract (KICKOFF.md section 6): every change goes through an idempotent API call, one at a time
 * and in order. A transient failure pauses the queue in an error state and keeps the change (and its key) until
 * `retry()`; nothing is dropped. A permanent failure (422, 409, …) is rejected to the caller, who shows it inline.
 */
export class WriteQueue {
  private entries: Entry[] = [];
  private running = false;
  private paused = false;
  private snapshot: QueueSnapshot = { state: 'idle', pending: 0, lastSavedAt: null, error: null, label: null };
  private readonly listeners = new Set<() => void>();
  private readonly controller = new AbortController();
  private readonly isTransient: (e: unknown) => boolean;
  private readonly now: () => number;
  private readonly newKey: () => string;

  constructor(options: WriteQueueOptions = {}) {
    this.isTransient = options.isTransient ?? defaultTransient;
    this.now = options.now ?? Date.now;
    this.newKey = options.newKey ?? newIdempotencyKey;
  }

  enqueue<T>(job: WriteJob<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const waiter = { resolve: resolve as (v: never) => void, reject };
      const replaceable = job.coalesceKey
        ? this.entries.find((e, i) => e.job.coalesceKey === job.coalesceKey && !(i === 0 && this.running))
        : undefined;
      if (replaceable) {
        // The body changed, so it is a different logical write and needs its own key.
        replaceable.job = job as WriteJob<unknown>;
        replaceable.key = this.newKey();
        replaceable.waiters.push(waiter);
      } else {
        this.entries.push({ job: job as WriteJob<unknown>, key: this.newKey(), waiters: [waiter] });
      }
      this.publish();
      void this.pump();
    });
  }

  /** Resumes after a transient failure, resending the same write with the same idempotency key. */
  retry(): void {
    if (!this.paused) return;
    this.paused = false;
    this.publish();
    void this.pump();
  }

  hasPending(): boolean {
    return this.entries.length > 0;
  }

  getSnapshot = (): QueueSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Stops the running write (page teardown). Queued writes are rejected with an AbortError. */
  dispose(): void {
    this.controller.abort();
    const abort = new DOMException('The page was closed', 'AbortError');
    for (const e of this.entries.splice(0)) e.waiters.forEach((w) => w.reject(abort));
    this.publish();
  }

  private async pump(): Promise<void> {
    if (this.running || this.paused || this.controller.signal.aborted) return;
    const head = this.entries[0];
    if (!head) return;
    this.running = true;
    this.publish();
    try {
      const value = await head.job.run({ idempotencyKey: head.key, signal: this.controller.signal });
      this.remove(head);
      this.snapshot = { ...this.snapshot, lastSavedAt: this.now(), error: null };
      head.waiters.forEach((w) => w.resolve(value as never));
    } catch (e) {
      if (this.isTransient(e) && !this.controller.signal.aborted) {
        this.paused = true;
        this.snapshot = { ...this.snapshot, error: e instanceof ApiError ? e : null };
      } else {
        this.remove(head);
        head.waiters.forEach((w) => w.reject(e));
      }
    } finally {
      this.running = false;
    }
    this.publish();
    void this.pump();
  }

  /** Removes by identity: `dispose()` may have emptied the list while this write was running. */
  private remove(entry: Entry): void {
    const i = this.entries.indexOf(entry);
    if (i >= 0) this.entries.splice(i, 1);
  }

  private publish(): void {
    const head = this.entries[0];
    const state: SaveState = this.paused ? 'error' : this.entries.length > 0 ? 'saving' : 'idle';
    this.snapshot = {
      state,
      pending: this.entries.length,
      lastSavedAt: this.snapshot.lastSavedAt,
      error: this.paused ? this.snapshot.error : null,
      label: head?.job.label ?? null,
    };
    this.listeners.forEach((l) => l());
  }
}
