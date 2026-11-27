import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/problem';
import { WriteQueue, type WriteContext } from './writeQueue';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function makeQueue() {
  let n = 0;
  let clock = 1_000;
  const queue = new WriteQueue({ newKey: () => `key-${++n}`, now: () => clock });
  return { queue, tick: (ms: number) => (clock += ms) };
}

const networkDown = () => new ApiError({ status: 0, code: 'network_error', title: 'offline' });

describe('WriteQueue', () => {
  it('runs writes one at a time, in order, and reports saving then idle', async () => {
    const { queue } = makeQueue();
    const order: string[] = [];
    const first = deferred();
    const a = queue.enqueue({
      label: 'a',
      run: async () => {
        order.push('a:start');
        await first.promise;
        order.push('a:end');
        return 'A';
      },
    });
    const b = queue.enqueue({ label: 'b', run: async () => (order.push('b'), 'B') });
    expect(queue.getSnapshot()).toMatchObject({ state: 'saving', pending: 2, label: 'a' });
    await flush();
    expect(order).toEqual(['a:start']);
    first.resolve();
    await expect(a).resolves.toBe('A');
    await expect(b).resolves.toBe('B');
    expect(order).toEqual(['a:start', 'a:end', 'b']);
    expect(queue.getSnapshot()).toMatchObject({ state: 'idle', pending: 0, lastSavedAt: 1_000, error: null });
  });

  it('keeps a write queued after a transient failure and retries it with the same idempotency key', async () => {
    const { queue, tick } = makeQueue();
    const keys: string[] = [];
    let fail = true;
    const result = queue.enqueue({
      label: 'your answer',
      run: async ({ idempotencyKey }: WriteContext) => {
        keys.push(idempotencyKey);
        if (fail) throw networkDown();
        return 'saved';
      },
    });
    const later = queue.enqueue({ label: 'later', run: async () => 'later' });
    await flush();
    const snap = queue.getSnapshot();
    expect(snap.state).toBe('error');
    expect(snap.pending).toBe(2);
    expect(snap.label).toBe('your answer');
    expect(snap.error?.code).toBe('network_error');

    // Nothing moves on while paused: the later write must not overtake the failed one.
    await flush();
    expect(keys).toEqual(['key-1']);

    fail = false;
    tick(500);
    queue.retry();
    await expect(result).resolves.toBe('saved');
    await expect(later).resolves.toBe('later');
    expect(keys).toEqual(['key-1', 'key-1']);
    expect(queue.getSnapshot()).toMatchObject({ state: 'idle', pending: 0, lastSavedAt: 1_500, error: null });
  });

  it('hands permanent failures back to the caller and carries on with the next write', async () => {
    const { queue } = makeQueue();
    const conflict = new ApiError({ status: 409, code: 'stale_turn', title: 'Moved on' });
    const a = queue.enqueue({
      label: 'a',
      run: async () => {
        throw conflict;
      },
    });
    const b = queue.enqueue({ label: 'b', run: async () => 'B' });
    await expect(a).rejects.toBe(conflict);
    await expect(b).resolves.toBe('B');
    expect(queue.getSnapshot().state).toBe('idle');
  });

  it('treats 503 storage_not_configured as permanent, but other 5xx as transient', async () => {
    expect(new ApiError({ status: 503, code: 'storage_not_configured', title: 'x' }).transient).toBe(false);
    expect(new ApiError({ status: 503, code: 'unavailable', title: 'x' }).transient).toBe(true);
    expect(new ApiError({ status: 422, code: 'validation_failed', title: 'x' }).transient).toBe(false);
  });

  it('coalesces a queued write with a newer one for the same resource, with a fresh key', async () => {
    const { queue } = makeQueue();
    const gate = deferred();
    const seen: Array<[string, string]> = [];
    const running = queue.enqueue({
      label: 'title',
      coalesceKey: 'project:title',
      run: async ({ idempotencyKey }) => {
        await gate.promise;
        seen.push(['A', idempotencyKey]);
        return 'A';
      },
    });
    const b = queue.enqueue({
      label: 'title',
      coalesceKey: 'project:title',
      run: async ({ idempotencyKey }) => (seen.push(['B', idempotencyKey]), 'B'),
    });
    const c = queue.enqueue({
      label: 'title',
      coalesceKey: 'project:title',
      run: async ({ idempotencyKey }) => (seen.push(['C', idempotencyKey]), 'C'),
    });
    // The running write is never replaced; the two queued ones collapse into the newest.
    expect(queue.getSnapshot().pending).toBe(2);
    gate.resolve();
    await expect(running).resolves.toBe('A');
    await expect(b).resolves.toBe('C');
    await expect(c).resolves.toBe('C');
    expect(seen).toEqual([
      ['A', 'key-1'],
      ['C', 'key-3'],
    ]);
  });

  it('notifies subscribers and stops notifying after unsubscribe', async () => {
    const { queue } = makeQueue();
    let calls = 0;
    const off = queue.subscribe(() => calls++);
    await queue.enqueue({ label: 'a', run: async () => 1 });
    expect(calls).toBeGreaterThan(0);
    const before = calls;
    off();
    await queue.enqueue({ label: 'b', run: async () => 2 });
    expect(calls).toBe(before);
  });

  it('rejects queued writes on dispose and reports nothing pending', async () => {
    const { queue } = makeQueue();
    const gate = deferred();
    const a = queue.enqueue({ label: 'a', run: () => gate.promise });
    const b = queue.enqueue({ label: 'b', run: async () => 'b' });
    queue.dispose();
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    expect(queue.hasPending()).toBe(false);
  });
});
