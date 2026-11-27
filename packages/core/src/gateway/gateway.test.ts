import { z } from 'zod';
import { beforeEach, describe, expect, it } from 'vitest';
import { GatewayError } from './errors.js';
import { ModelGateway, type GatewayOptions } from './gateway.js';
import { ctx, MemoryPorts, model, profile, result, ScriptedAdapter, silentLogger } from '../test/fakes.js';

const Answer = z.object({ title: z.string().min(1), shots: z.number().int() });
const req = { system: 'You plan shots.', messages: [{ role: 'user' as const, content: 'Plan it.' }] };

function gateway(
  adapters: GatewayOptions['adapters'],
  ports: MemoryPorts,
  extra: Partial<GatewayOptions> = {},
): ModelGateway {
  return new ModelGateway({
    adapters,
    config: ports,
    budget: ports,
    usage: ports,
    logger: silentLogger,
    backoff: { baseMs: 1, capMs: 2 },
    ...extra,
  });
}

beforeEach(() => {
  silentLogger.lines.length = 0;
});

describe('ModelGateway', () => {
  it('returns validated JSON and meters the call with cost, step and shot', async () => {
    const openai = new ScriptedAdapter('openai', [result({ text: '{"title":"Wolf","shots":17}' })]);
    const ports = new MemoryPorts(() => profile());
    const out = await gateway({ openai }, ports).generateJson('planner', ctx, req, Answer, 'plan');

    expect(out.value).toEqual({ title: 'Wolf', shots: 17 });
    expect(out.usedBackup).toBe(false);
    expect(out.costUsd).toBeCloseTo(0.002 + 0.004);
    expect(ports.rows).toHaveLength(1);
    expect(ports.rows[0]).toMatchObject({
      step: 'plan_scene',
      shotId: 'S01_SH01',
      role: 'planner',
      modelId: 'gpt-6.2-sol',
      inputTokens: 1000,
      note: '',
    });
    expect(ports.spent).toBeCloseTo(out.costUsd);
    const call = openai.calls[0];
    expect(call?.structured?.name).toBe('plan');
    expect(call?.params.maxOutputTokens).toBe(1000);
  });

  it('retries a retryable error on the same model', async () => {
    const openai = new ScriptedAdapter('openai', [new GatewayError('overloaded', 'busy'), result({ text: 'ok' })]);
    const ports = new MemoryPorts(() => profile());
    const out = await gateway({ openai }, ports).generateText('planner', ctx, req);
    expect(out).toMatchObject({ value: 'ok', attempts: 2, usedBackup: false });
  });

  it('retries invalid JSON, metering both responses', async () => {
    const openai = new ScriptedAdapter('openai', [
      result({ text: '{"title":""}' }),
      result({ text: '{"title":"Wolf","shots":3}' }),
    ]);
    const ports = new MemoryPorts(() => profile());
    const out = await gateway({ openai }, ports).generateJson('planner', ctx, req, Answer, 'plan');
    expect(out.value.shots).toBe(3);
    expect(ports.rows.map((r) => r.note)).toEqual(['invalid_output', 'retry 1']);
  });

  it('fails over to the backup on another provider when the main model keeps failing', async () => {
    const openai = new ScriptedAdapter('openai', [
      new GatewayError('server_error', 'boom'),
      new GatewayError('server_error', 'boom'),
      new GatewayError('server_error', 'boom'),
    ]);
    const anthropic = new ScriptedAdapter('anthropic', [
      result({ text: 'from claude', servedModel: 'claude-sonnet-5-5' }),
    ]);
    const backup = model({ id: 'm-backup', provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    const ports = new MemoryPorts(() => profile({ backup }));
    const out = await gateway({ openai, anthropic }, ports).generateText('planner', ctx, req);
    expect(out).toMatchObject({ value: 'from claude', provider: 'anthropic', usedBackup: true, attempts: 4 });
    expect(ports.rows[0]?.note).toBe('backup model');
  });

  it('never fails over a refusal', async () => {
    const openai = new ScriptedAdapter('openai', [result({ finish: 'refusal', text: '' })]);
    const anthropic = new ScriptedAdapter('anthropic', [result()]);
    const ports = new MemoryPorts(() =>
      profile({ backup: model({ provider: 'anthropic', modelId: 'claude-sonnet-5-5' }) }),
    );
    await expect(gateway({ openai, anthropic }, ports).generateText('planner', ctx, req)).rejects.toMatchObject({
      kind: 'refusal',
    });
    expect(anthropic.calls).toHaveLength(0);
    expect(ports.rows).toHaveLength(1);
  });

  it('does not retry an auth error but does try the backup', async () => {
    const openai = new ScriptedAdapter('openai', [new GatewayError('auth', 'bad key')]);
    const gemini = new ScriptedAdapter('gemini', [result()]);
    const ports = new MemoryPorts(() => profile({ backup: model({ provider: 'gemini', modelId: 'gemini-4-neon' }) }));
    const out = await gateway({ openai, gemini }, ports).generateText('planner', ctx, req);
    expect(openai.calls).toHaveLength(1);
    expect(out.provider).toBe('gemini');
  });

  it('sends the call to the backup when the provider asks for a long wait', async () => {
    const openai = new ScriptedAdapter('openai', [
      new GatewayError('rate_limited', 'slow down', { retryAfterMs: 60_000 }),
    ]);
    const gemini = new ScriptedAdapter('gemini', [result()]);
    const ports = new MemoryPorts(() => profile({ backup: model({ provider: 'gemini', modelId: 'gemini-4-neon' }) }));
    await gateway({ openai, gemini }, ports).generateText('planner', ctx, req);
    expect(openai.calls).toHaveLength(1);
  });

  it('reports a truncated answer instead of returning half of it', async () => {
    const openai = new ScriptedAdapter('openai', [result({ finish: 'length' })]);
    const ports = new MemoryPorts(() => profile());
    await expect(gateway({ openai }, ports).generateText('planner', ctx, req)).rejects.toMatchObject({
      kind: 'truncated',
    });
  });

  it('stops before calling a model when the budget is used up', async () => {
    const openai = new ScriptedAdapter('openai', [result()]);
    const ports = new MemoryPorts(() => profile());
    ports.limitUsd = 0;
    await expect(gateway({ openai }, ports).generateText('planner', ctx, req)).rejects.toMatchObject({
      kind: 'budget_exceeded',
    });
    expect(openai.calls).toHaveLength(0);
  });

  it('refuses a role whose models lack a needed capability', async () => {
    const ports = new MemoryPorts(() => profile({ role: 'transcriber' }));
    await expect(
      gateway({}, ports).transcribe(ctx, { bytes: new Uint8Array(1), mimeType: 'audio/mpeg', fileName: 'a.mp3' }),
    ).rejects.toMatchObject({
      kind: 'capability',
    });
  });

  it('says when no model is set for a role', async () => {
    const ports = new MemoryPorts(() => null);
    await expect(gateway({}, ports).generateText('planner', ctx, req)).rejects.toMatchObject({
      kind: 'not_configured',
    });
  });

  it('caps max output tokens at what the model supports', async () => {
    const openai = new ScriptedAdapter('openai', [result()]);
    const ports = new MemoryPorts(() => profile({ primary: model({ maxOutputTokens: 500 }) }));
    await gateway({ openai }, ports).generateText('planner', ctx, { ...req, maxOutputTokens: 9000 });
    expect(openai.calls[0]?.params.maxOutputTokens).toBe(500);
  });

  it('opens the circuit after repeated failures and skips the model until the cooldown ends', async () => {
    const failures = Array.from({ length: 6 }, () => new GatewayError('server_error', 'down'));
    const openai = new ScriptedAdapter('openai', [...failures, result()]);
    const ports = new MemoryPorts(() => profile());
    const gw = gateway({ openai }, ports, { breaker: { failureThreshold: 3, cooldownMs: 60_000 } });
    await expect(gw.generateText('planner', ctx, req)).rejects.toMatchObject({ kind: 'server_error' });
    expect(gw.breakerState('openai', 'gpt-6.2-sol')).toBe('open');
    await expect(gw.generateText('planner', ctx, req)).rejects.toMatchObject({ kind: 'circuit_open' });
    expect(openai.calls).toHaveLength(3);
  });

  it('stops at once when the caller cancels', async () => {
    const openai = new ScriptedAdapter('openai', [result()]);
    const ports = new MemoryPorts(() => profile());
    const ac = new AbortController();
    ac.abort(new Error('client went away'));
    await expect(
      gateway({ openai }, ports).generateText('planner', { ...ctx, signal: ac.signal }, req),
    ).rejects.toMatchObject({ kind: 'cancelled' });
    expect(openai.calls).toHaveLength(0);
  });

  it('keeps the answer when metering fails, and logs it for reconciliation', async () => {
    const openai = new ScriptedAdapter('openai', [result({ text: 'kept' })]);
    const ports = new MemoryPorts(() => profile());
    ports.record = () => Promise.reject(new Error('db down'));
    const out = await gateway({ openai }, ports).generateText('planner', ctx, req);
    expect(out.value).toBe('kept');
    expect(silentLogger.lines.some((l) => l.level === 'error' && l.msg === 'usage metering failed')).toBe(true);
  });

  it('never logs prompts, answers or keys', async () => {
    const openai = new ScriptedAdapter('openai', [result({ text: 'SECRET ANSWER' })]);
    const ports = new MemoryPorts(() => profile());
    await gateway({ openai }, ports).generateText('planner', ctx, { system: 'SECRET PROMPT', messages: req.messages });
    const logged = JSON.stringify(silentLogger.lines);
    expect(logged).not.toContain('SECRET');
    expect(logged).not.toContain('sk-test-key');
  });
});

describe('ModelGateway.checkModel', () => {
  it('runs a tiny structured call on exactly the given model, with no backup', async () => {
    const openai = new ScriptedAdapter('openai', [result({ text: '{"ok":true}' })]);
    const ports = new MemoryPorts(() => null);
    const out = await gateway({ openai }, ports).checkModel({ ...ctx, step: 'settings_test' }, model());
    expect(out.value).toEqual({ ok: true });
    expect(openai.calls[0]?.structured?.name).toBe('connection_check');
    expect(ports.rows[0]?.step).toBe('settings_test');
  });
});

describe('ModelGateway local back-pressure', () => {
  it('fails over without opening the circuit of a healthy provider when the process queue is full', async () => {
    const openai = new ScriptedAdapter('openai', [result()]);
    const anthropic = new ScriptedAdapter(
      'anthropic',
      Array.from({ length: 10 }, () => result({ text: 'backup' })),
    );
    const ports = new MemoryPorts(() =>
      profile({ backup: model({ provider: 'anthropic', modelId: 'claude-sonnet-5-5' }) }),
    );
    const gw = gateway({ openai, anthropic }, ports, {
      limiter: { concurrency: 0, maxQueue: 0 },
      breaker: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    for (let i = 0; i < 3; i++) await expect(gw.generateText('planner', ctx, req)).rejects.toBeTruthy();
    expect(gw.breakerState('openai', 'gpt-6.2-sol')).toBe('closed');
    expect(openai.calls).toHaveLength(0);
  });
});
