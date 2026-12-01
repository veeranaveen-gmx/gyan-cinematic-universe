import { describe, expect, it } from 'vitest';
import { ModelTurnOutput } from '@gcu/shared';
import { CircuitBreakers } from './breaker.js';
import { computeCost } from './cost.js';
import { GatewayError, kindForStatus, parseRetryAfter, scrubSecrets } from './errors.js';
import { forDialect, toJsonSchema } from './json-schema.js';
import { ConcurrencyLimiter } from './limiter.js';
import { backoffDelay } from './retry.js';
import { ZERO_USAGE } from './types.js';

describe('cost', () => {
  const pricing = { inPerMTok: 2, cachedInPerMTok: 0.5, outPerMTok: 8, gpuSecond: 0.001, imageOutPerMTok: 100 };

  it('bills cached input at the cached price and the rest at list price', () => {
    const cost = computeCost(
      { ...ZERO_USAGE, inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 },
      pricing,
    );
    expect(cost).toEqual({ usd: 1.2 + 0.2 + 0.8, priced: true });
  });

  it('bills drawn images at the image output price and the rest of the output at the text price', () => {
    const cost = computeCost(
      { ...ZERO_USAGE, inputTokens: 1_000_000, outputTokens: 1_100_000, imageOutputTokens: 1_000_000, images: 893 },
      pricing,
    );
    expect(cost).toEqual({ usd: 2 + 0.8 + 100, priced: true });
    expect(
      computeCost({ ...ZERO_USAGE, outputTokens: 1120, imageOutputTokens: 1120 }, { ...pricing, imageOutPerMTok: null })
        .priced,
    ).toBe(false);
  });

  it('bills reference images at the image input price when the model has one', () => {
    const usage = { ...ZERO_USAGE, inputTokens: 1_000_000, imageInputTokens: 800_000, outputTokens: 0 };
    // GPT Image: $5 text in, $8 image in.
    expect(computeCost(usage, { ...pricing, inPerMTok: 5, imageInPerMTok: 8 }).usd).toBeCloseTo(1 + 6.4, 8);
    // Without an image input price, reference images are ordinary input.
    expect(computeCost(usage, { ...pricing, inPerMTok: 5 }).usd).toBeCloseTo(5, 8);
  });

  it('falls back to the input price when there is no cached price', () => {
    const cost = computeCost(
      { ...ZERO_USAGE, inputTokens: 1_000_000, cachedInputTokens: 1_000_000 },
      { ...pricing, cachedInPerMTok: null },
    );
    expect(cost.usd).toBe(2);
  });

  it('marks a call unpriced when something it used has no price', () => {
    expect(computeCost({ ...ZERO_USAGE, outputTokens: 10 }, { ...pricing, outPerMTok: null }).priced).toBe(false);
    expect(computeCost({ ...ZERO_USAGE, audioSeconds: 30 }, pricing).priced).toBe(false);
  });

  it('bills local models by GPU seconds', () => {
    expect(
      computeCost(
        { ...ZERO_USAGE, gpuSeconds: 12.5 },
        { inPerMTok: null, cachedInPerMTok: null, outPerMTok: null, gpuSecond: 0.002, imageOutPerMTok: null },
      ),
    ).toEqual({
      usd: 0.025,
      priced: true,
    });
  });
});

describe('errors', () => {
  it('classifies status codes', () => {
    expect(kindForStatus(429)).toBe('rate_limited');
    expect(kindForStatus(529)).toBe('overloaded');
    expect(kindForStatus(401)).toBe('auth');
    expect(kindForStatus(502)).toBe('server_error');
  });

  it('reads retry-after as seconds or a date', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeUndefined();
  });

  it('never keeps key fragments in messages', () => {
    expect(scrubSecrets('Incorrect API key provided: sk-proj-abc***wxyz.')).toBe(
      'Incorrect API key provided: sk-proj-[redacted].',
    );
    expect(new GatewayError('auth', 'bad key AIzaSyD-1234567890').message).toBe('bad key AIza[redacted]');
  });

  it('never fails over on a refusal', () => {
    expect(new GatewayError('refusal', 'no').failover).toBe(false);
    expect(new GatewayError('quota', 'no').failover).toBe(true);
  });
});

describe('backoff', () => {
  it('stays within the capped exponential window', () => {
    const opts = { baseMs: 400, capMs: 8000 };
    expect(backoffDelay(0, opts, () => 0.999)).toBe(399);
    expect(backoffDelay(10, opts, () => 0.5)).toBe(4000);
  });
});

describe('circuit breaker', () => {
  it('opens after repeated failures, lets one trial through after the cooldown, and closes on success', () => {
    let now = 0;
    const b = new CircuitBreakers({ failureThreshold: 3, cooldownMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) b.onFailure('k');
    expect(b.tryAcquire('k')).toBe(false);
    now = 1001;
    expect(b.tryAcquire('k')).toBe(true);
    expect(b.tryAcquire('k')).toBe(false);
    b.onSuccess('k');
    expect(b.state('k')).toBe('closed');
  });

  it('reopens at once when the trial call fails', () => {
    let now = 0;
    const b = new CircuitBreakers({ failureThreshold: 2, cooldownMs: 1000, now: () => now });
    b.onFailure('k');
    b.onFailure('k');
    now = 2000;
    b.tryAcquire('k');
    b.onFailure('k');
    expect(b.state('k')).toBe('open');
  });
});

describe('concurrency limiter', () => {
  it('queues beyond the limit, hands slots over in order, and rejects when the queue is full', async () => {
    const l = new ConcurrencyLimiter({ concurrency: 1, maxQueue: 1 });
    const first = await l.acquire('p');
    const order: string[] = [];
    const second = l.acquire('p').then((release) => {
      order.push('second');
      return release;
    });
    await expect(l.acquire('p')).rejects.toMatchObject({ kind: 'overloaded' });
    expect(l.waiting('p')).toBe(1);
    first();
    (await second)();
    expect(order).toEqual(['second']);
    expect(l.inFlight('p')).toBe(0);
  });

  it('drops a waiter whose caller gave up', async () => {
    const l = new ConcurrencyLimiter({ concurrency: 1, maxQueue: 5 });
    const held = await l.acquire('p');
    const ac = new AbortController();
    const waiting = l.acquire('p', ac.signal);
    ac.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
    expect(l.waiting('p')).toBe(0);
    held();
    expect(l.inFlight('p')).toBe(0);
  });
});

describe('json schema dialects', () => {
  const base = toJsonSchema(ModelTurnOutput);

  it('drops the $schema marker', () => {
    expect(base).not.toHaveProperty('$schema');
  });

  it('makes OpenAI schemas strict and drops keywords strict mode rejects', () => {
    const s = forDialect(base, 'openai') as { properties: Record<string, Record<string, unknown>>; required: string[] };
    expect(s.required).toEqual(Object.keys(s.properties));
    expect(s.properties.question).toEqual({ type: 'string' });
    expect(s.properties.slotKey).toHaveProperty('pattern');
    expect(JSON.stringify(s)).not.toContain('minLength');
  });

  it('turns an optional field into a required nullable one for OpenAI', () => {
    const s = forDialect({ type: 'object', properties: { a: { type: 'string' } }, required: [] }, 'openai');
    expect(s).toEqual({
      type: 'object',
      properties: { a: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
      required: ['a'],
      additionalProperties: false,
    });
  });

  it('writes nullable fields as type arrays for Gemini', () => {
    const s = forDialect(base, 'gemini') as { properties: Record<string, Record<string, unknown>> };
    expect(s.properties.flag).toEqual({ type: ['string', 'null'], enum: ['tone', 'missing', 'continuity', null] });
    expect(s.properties.proposal).toEqual({ type: ['string', 'null'] });
  });

  it('treats property names as names, not keywords', () => {
    const s = forDialect(
      { type: 'object', properties: { default: { type: 'string' }, format: { type: 'number' } } },
      'gemini',
    );
    expect(Object.keys((s as { properties: object }).properties)).toEqual(['default', 'format']);
  });
});

describe('net guard', () => {
  it('sees link-local addresses in every spelling, including hex IPv4-mapped IPv6', async () => {
    const { isLinkLocal } = await import('./net-guard.js');
    for (const a of [
      '169.254.169.254',
      '[::ffff:169.254.169.254]',
      '::ffff:a9fe:a9fe',
      '0:0:0:0:0:ffff:a9fe:a9fe',
      'fe80::1',
      'fd00:ec2::254',
    ]) {
      expect(isLinkLocal(a), a).toBe(true);
    }
    expect(isLinkLocal('::ffff:a00:1')).toBe(false);
    expect(isLinkLocal('10.0.0.1')).toBe(false);
  });

  it('re-resolves custom hosts on every call and skips the providers own hosts', async () => {
    const { assertSafeUrl } = await import('./net-guard.js');
    await expect(
      assertSafeUrl('http://rebind.example.com/api', () => Promise.resolve(['169.254.169.254'])),
    ).rejects.toMatchObject({ kind: 'permission' });
    await expect(assertSafeUrl('http://metadata.google.internal/')).rejects.toMatchObject({ kind: 'permission' });
    await expect(
      assertSafeUrl('http://gpu.example.com/api', () => Promise.resolve(['10.0.0.9'])),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeUrl('https://api.openai.com/v1/responses', () => Promise.reject(new Error('no lookup expected'))),
    ).resolves.toBeUndefined();
  });
});
