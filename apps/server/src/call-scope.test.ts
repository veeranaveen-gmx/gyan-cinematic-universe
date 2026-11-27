import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { installRequestDeadline } from './api.js';
import { currentSignal } from './call-scope.js';

describe('request deadline scope (real HTTP)', () => {
  const app = Fastify();
  let seen: Promise<boolean> | null = null;

  afterEach(async () => {
    await app.close();
  });

  it('keeps a POST with a body running after the body is read, and aborts when the client goes away', async () => {
    installRequestDeadline(app);
    app.post('/slow', async () => {
      const signal = currentSignal()!;
      await new Promise((r) => setTimeout(r, 300));
      return { aborted: signal.aborted };
    });
    app.post('/hang', async () => {
      const signal = currentSignal()!;
      seen = new Promise((resolve) => signal.addEventListener('abort', () => resolve(true), { once: true }));
      await new Promise((r) => setTimeout(r, 2000));
      return {};
    });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });

    const ok = await fetch(`${base}/slow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(await ok.json()).toEqual({ aborted: false });

    const client = new AbortController();
    const pending = fetch(`${base}/hang`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: client.signal,
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 200));
    client.abort();
    await pending;
    expect(await seen).toBe(true);
  });
});
