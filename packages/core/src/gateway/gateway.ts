import { missingCapabilities, type AgentRole, type Capability, type Provider } from '@gcu/shared';
import { z } from 'zod';
import { CircuitBreakers, type BreakerOptions } from './breaker.js';
import { computeCost } from './cost.js';
import { GatewayError, isGatewayError } from './errors.js';
import { toJsonSchema } from './json-schema.js';
import { ConcurrencyLimiter, type LimiterOptions } from './limiter.js';
import { backoffDelay, sleep, type BackoffOptions } from './retry.js';
import type {
  AdapterResult,
  CallContext,
  CallSettings,
  ChatMessage,
  DiscoveredModel,
  GeneratedImage,
  ImageInput,
  ImageResult,
  ImageSize,
  ProviderAdapter,
  SpeechResult,
  VoiceCreated,
  AudioInputFile,
  ProviderConnection,
  ResolvedModel,
  ResolvedProfile,
  TranscribeResult,
  Usage,
} from './types.js';
import { ZERO_USAGE } from './types.js';

/** Where the gateway reads each role's models and decrypted connections. Implementations cache briefly. */
export interface GatewayConfigPort {
  resolveProfile(tenantId: string, role: AgentRole): Promise<ResolvedProfile | null>;
}

export interface BudgetPort {
  /** Throws nothing; says whether the workspace and project may spend more. */
  check(ctx: CallContext): Promise<{ allowed: true } | { allowed: false; reason: string }>;
  add(ctx: CallContext, usd: number): Promise<void>;
}

export interface UsageRecord {
  tenantId: string;
  projectId: string | null;
  shotId: string | null;
  step: string;
  role: AgentRole;
  provider: Provider;
  modelId: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  images: number;
  gpuSeconds: number;
  costUsd: number;
  latencyMs: number;
  note: string;
}

export interface UsagePort {
  record(row: UsageRecord): Promise<void>;
}

/** The subset of pino the gateway uses. Prompts, answers and keys are never logged. */
export interface GatewayLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface GatewayOptions {
  adapters: Partial<Record<Provider, ProviderAdapter>>;
  config: GatewayConfigPort;
  budget: BudgetPort;
  usage: UsagePort;
  logger: GatewayLogger;
  /** Deadline for one provider call. */
  timeoutMs?: { text: number; transcribe: number; discovery: number; image?: number };
  /** Extra attempts on the same model for retryable errors. */
  maxRetries?: number;
  backoff?: BackoffOptions;
  /** A provider asking us to wait longer than this sends the call to the backup instead. */
  maxRetryAfterMs?: number;
  breaker?: BreakerOptions;
  limiter?: LimiterOptions;
  defaultMaxOutputTokens?: number;
  random?: () => number;
  now?: () => number;
}

export interface TextRequest {
  system: string;
  messages: readonly ChatMessage[];
  /** Overrides the role's setting for this call. */
  maxOutputTokens?: number;
}

/** One drawn image: instructions, the references to follow, and its shape. */
export interface ImageGenRequest {
  system: string;
  prompt: string;
  references: readonly ImageInput[];
  aspectRatio: string;
  size: ImageSize;
}

/** One spoken line: words read exactly as written, `style` says how. */
export interface SpeechGenRequest {
  text: string;
  style: string;
  voice: string;
}

export type VoiceGenRequest = { displayName: string } & (
  { kind: 'designed'; description: string } | { kind: 'replicated'; source: AudioInputFile; consent: AudioInputFile }
);

export interface AudioInput {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  language?: string;
}

/** Per-call options. `profile` replaces the role's stored profile, e.g. to test a model before saving it. */
export interface CallOptions {
  profile?: ResolvedProfile;
  /** Same-model retries for an answer that fails validation. Callers with their own repair loop set 0. */
  invalidOutputRetries?: number;
}

export interface GatewayResult<T> {
  value: T;
  provider: Provider;
  modelId: string;
  servedModel: string;
  usedBackup: boolean;
  attempts: number;
  usage: Usage;
  costUsd: number;
  promptVersion: string;
}

type RawResult = AdapterResult | TranscribeResult | ImageResult | SpeechResult | VoiceCreated;

interface Plan<T> {
  role: AgentRole;
  needs: readonly Capability[];
  timeoutMs: number;
  maxOutputTokens: number | undefined;
  call: (
    adapter: ProviderAdapter,
    model: ResolvedModel,
    settings: CallSettings,
    signal: AbortSignal,
  ) => Promise<RawResult>;
  interpret: (raw: RawResult, model: ResolvedModel) => T;
}

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** A request that shows the model images (or plays it audio) also needs a model that can read (or hear) them. */
function textNeeds(req: TextRequest, base: Capability[]): Capability[] {
  const needs = [...base];
  if (req.messages.some((m) => (m.images?.length ?? 0) > 0)) needs.push('vision');
  if (req.messages.some((m) => (m.audio?.length ?? 0) > 0)) needs.push('audio');
  return needs;
}

function hasImages(req: TextRequest): boolean {
  return req.messages.some((m) => (m.images?.length ?? 0) > 0 || (m.audio?.length ?? 0) > 0);
}

const CheckAnswer = z.object({ ok: z.boolean() });
const CHECK_REQUEST: TextRequest = {
  system: 'You are a connection check. Answer with the requested JSON only.',
  messages: [{ role: 'user', content: 'Reply with ok set to true.' }],
};

/** A silent 16 kHz mono 16-bit PCM WAV clip. */
export function silentWav(ms: number): Uint8Array {
  const sampleRate = 16_000;
  const dataBytes = Math.round((sampleRate * ms) / 1000) * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(buf);
}

/**
 * The single way the product calls a model. Resolves the role to its models, checks capability and budget,
 * limits concurrency per provider, retries with jittered backoff, fails over to the backup model,
 * meters every response and validates structured answers before anyone sees them.
 */
export class ModelGateway {
  readonly #opts: Required<Omit<GatewayOptions, 'adapters' | 'config' | 'budget' | 'usage' | 'logger'>>;
  readonly #adapters: Partial<Record<Provider, ProviderAdapter>>;
  readonly #config: GatewayConfigPort;
  readonly #budget: BudgetPort;
  readonly #usage: UsagePort;
  readonly #log: GatewayLogger;
  readonly #breakers: CircuitBreakers;
  readonly #limiter: ConcurrencyLimiter;

  constructor(opts: GatewayOptions) {
    this.#adapters = opts.adapters;
    this.#config = opts.config;
    this.#budget = opts.budget;
    this.#usage = opts.usage;
    this.#log = opts.logger;
    const now = opts.now ?? Date.now;
    this.#opts = {
      timeoutMs: opts.timeoutMs ?? { text: 120_000, transcribe: 300_000, discovery: 20_000 },
      maxRetries: opts.maxRetries ?? 2,
      backoff: opts.backoff ?? { baseMs: 400, capMs: 8_000 },
      maxRetryAfterMs: opts.maxRetryAfterMs ?? 20_000,
      breaker: opts.breaker ?? { failureThreshold: 5, cooldownMs: 30_000, now },
      limiter: opts.limiter ?? { concurrency: 32, maxQueue: 1_000 },
      // Reasoning models count their thinking against this cap, so it leaves room for it. It is a ceiling, not a cost:
      // only tokens actually written are billed.
      defaultMaxOutputTokens: opts.defaultMaxOutputTokens ?? 16_384,
      random: opts.random ?? Math.random,
      now,
    };
    this.#breakers = new CircuitBreakers({ now, ...this.#opts.breaker });
    this.#limiter = new ConcurrencyLimiter(this.#opts.limiter);
  }

  generateText(
    role: AgentRole,
    ctx: CallContext,
    req: TextRequest,
    opts: CallOptions = {},
  ): Promise<GatewayResult<string>> {
    return this.#run(ctx, opts, {
      role,
      needs: textNeeds(req, ['text']),
      timeoutMs: this.#opts.timeoutMs.text,
      maxOutputTokens: req.maxOutputTokens,
      call: (adapter, model, settings, signal) =>
        this.#withImages(adapter, model, req).generate(model.connection, {
          model: model.modelId,
          system: req.system,
          messages: req.messages,
          params: settings,
          signal,
        }),
      interpret: (raw, model) => {
        assertFinished(raw as AdapterResult, model);
        return (raw as AdapterResult).text;
      },
    });
  }

  /** Structured output: the provider is asked for JSON matching `schema`, and the answer is validated against it here. */
  generateJson<S extends z.ZodType>(
    role: AgentRole,
    ctx: CallContext,
    req: TextRequest,
    schema: S,
    name: string,
    opts: CallOptions = {},
  ): Promise<GatewayResult<z.output<S>>> {
    if (!NAME_PATTERN.test(name))
      throw new GatewayError('bad_request', 'schema names use letters, digits, _ and - only');
    const jsonSchema = toJsonSchema(schema);
    return this.#run(ctx, opts, {
      role,
      needs: textNeeds(req, ['text', 'json']),
      timeoutMs: this.#opts.timeoutMs.text,
      maxOutputTokens: req.maxOutputTokens,
      call: (adapter, model, settings, signal) =>
        this.#withImages(adapter, model, req).generate(model.connection, {
          model: model.modelId,
          system: req.system,
          messages: req.messages,
          params: settings,
          structured: { name, schema: jsonSchema },
          signal,
        }),
      interpret: (raw, model) => {
        assertFinished(raw as AdapterResult, model);
        return parseStructured((raw as AdapterResult).text, schema, model);
      },
    });
  }

  /**
   * Draws one image. Same pipeline as text: role resolution, capability and budget guards, limits, retries with
   * backoff, failover to the backup model, and metering (images and image tokens included).
   */
  generateImage(
    role: AgentRole,
    ctx: CallContext,
    req: ImageGenRequest,
    opts: CallOptions = {},
  ): Promise<GatewayResult<GeneratedImage>> {
    return this.#run(ctx, opts, {
      role,
      needs: req.references.length > 0 ? ['image', 'vision'] : ['image'],
      timeoutMs: this.#opts.timeoutMs.image ?? 240_000,
      maxOutputTokens: undefined,
      call: (adapter, model, _settings, signal) => {
        if (!adapter.generateImage) {
          throw new GatewayError('capability', `${model.provider} cannot draw images here`, {
            provider: model.provider,
            model: model.modelId,
          });
        }
        return adapter.generateImage(model.connection, {
          model: model.modelId,
          system: req.system,
          prompt: req.prompt,
          references: req.references,
          aspectRatio: req.aspectRatio,
          size: req.size,
          signal,
        });
      },
      interpret: (raw, model) => {
        const result = raw as ImageResult;
        const opts = { provider: model.provider, model: model.modelId, requestId: result.requestId };
        if (result.finish === 'filtered') throw new GatewayError('filtered', 'the provider blocked this image', opts);
        if (result.finish === 'refusal') throw new GatewayError('refusal', 'the model declined to draw this', opts);
        const first = result.images[0];
        // A reply with words and no picture is a bad answer, retried like invalid JSON.
        if (!first) throw new GatewayError('invalid_output', 'the model answered without an image', opts);
        return first;
      },
    });
  }

  /** Speaks one line in a chosen voice. Metered on its audio tokens like any other call. */
  speak(
    role: AgentRole,
    ctx: CallContext,
    req: SpeechGenRequest,
    opts: CallOptions = {},
  ): Promise<GatewayResult<{ audio: Uint8Array; mimeType: string }>> {
    return this.#run(ctx, opts, {
      role,
      needs: ['tts'],
      timeoutMs: this.#opts.timeoutMs.text,
      maxOutputTokens: undefined,
      call: (adapter, model, _settings, signal) => {
        if (!adapter.speak) {
          throw new GatewayError('capability', `${model.provider} cannot speak here`, {
            provider: model.provider,
            model: model.modelId,
          });
        }
        return adapter.speak(model.connection, { model: model.modelId, ...req, signal });
      },
      interpret: (raw, model) => {
        const r = raw as SpeechResult;
        const o = { provider: model.provider, model: model.modelId, requestId: r.requestId };
        if (r.finish === 'filtered') throw new GatewayError('filtered', 'the provider blocked this line', o);
        if (r.finish === 'refusal') throw new GatewayError('refusal', 'the model declined to speak this line', o);
        if (r.audio.byteLength === 0) throw new GatewayError('invalid_output', 'the model answered without audio', o);
        return { audio: r.audio, mimeType: r.mimeType };
      },
    });
  }

  /** Creates a custom voice (designed from a description, or replicated with the speaker's consent). */
  createVoice(
    role: AgentRole,
    ctx: CallContext,
    req: VoiceGenRequest,
    opts: CallOptions = {},
  ): Promise<GatewayResult<{ voiceId: string; sample: AudioInputFile | null }>> {
    return this.#run(ctx, opts, {
      role,
      needs: ['tts'],
      timeoutMs: this.#opts.timeoutMs.text,
      maxOutputTokens: undefined,
      call: (adapter, model, _settings, signal) => {
        if (!adapter.createVoice) {
          throw new GatewayError('capability', `${model.provider} cannot create voices here`, {
            provider: model.provider,
            model: model.modelId,
          });
        }
        return adapter.createVoice(model.connection, { model: model.modelId, ...req, signal } as never);
      },
      interpret: (raw) => {
        const r = raw as VoiceCreated;
        return { voiceId: r.voiceId, sample: r.sample };
      },
    });
  }

  transcribe(ctx: CallContext, audio: AudioInput, opts: CallOptions = {}): Promise<GatewayResult<string>> {
    return this.#run(ctx, opts, {
      role: 'transcriber',
      needs: ['audio'],
      timeoutMs: this.#opts.timeoutMs.transcribe,
      maxOutputTokens: undefined,
      call: (adapter, model, _settings, signal) => {
        if (!adapter.transcribe) {
          throw new GatewayError('capability', `${model.provider} cannot transcribe audio here`, {
            provider: model.provider,
            model: model.modelId,
          });
        }
        return adapter.transcribe(model.connection, {
          model: model.modelId,
          audio: audio.bytes,
          mimeType: audio.mimeType,
          fileName: audio.fileName,
          language: audio.language,
          signal,
        });
      },
      interpret: (raw) => (raw as TranscribeResult).text,
    });
  }

  /** Lists a provider's models with a candidate connection; Settings uses it to test a key before saving it. */
  async discover(provider: Provider, conn: ProviderConnection, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const adapter = this.#adapters[provider];
    if (!adapter) throw new GatewayError('not_configured', `${provider} is not available on this server`, { provider });
    const timeout = AbortSignal.timeout(this.#opts.timeoutMs.discovery);
    return adapter.listModels(conn, signal ? AbortSignal.any([signal, timeout]) : timeout);
  }

  /**
   * One tiny metered request to a single model, with no backup: structured output when the model supports it,
   * else plain text, else a short silent clip for transcription models. Settings uses it for "Test".
   */
  async checkModel(ctx: CallContext, model: ResolvedModel): Promise<GatewayResult<unknown>> {
    const profile: ResolvedProfile = {
      role: 'extractor',
      primary: model,
      backup: null,
      params: { maxOutputTokens: 1024, reasoningEffort: 'low' },
      promptVersion: 'settings-check',
    };
    if (model.capabilities.includes('json')) {
      return this.generateJson('extractor', ctx, CHECK_REQUEST, CheckAnswer, 'connection_check', { profile });
    }
    if (model.capabilities.includes('text')) {
      return this.generateText('story_editor', ctx, CHECK_REQUEST, { profile: { ...profile, role: 'story_editor' } });
    }
    if (model.capabilities.includes('tts')) {
      // One word in a preset voice: about a second of audio, a fraction of a cent.
      return this.speak(
        'voice_actor',
        ctx,
        { text: 'Ready.', style: '', voice: 'Kore' },
        {
          profile: { ...profile, role: 'voice_actor' },
        },
      );
    }
    if (model.capabilities.includes('image') && model.provider === 'openai') {
      // GPT Image models only draw (no text endpoint), and a test picture costs real money: the key listing this
      // exact model proves the connection, the key and access to it, for free.
      const listed = await this.discover(model.provider, model.connection, ctx.signal);
      if (!listed.some((m) => m.modelId === model.modelId)) {
        throw new GatewayError('not_found', `${model.modelId} is not available to this key`, {
          provider: model.provider,
          model: model.modelId,
        });
      }
      return {
        value: { listed: true },
        provider: model.provider,
        modelId: model.modelId,
        servedModel: model.modelId,
        usedBackup: false,
        attempts: 1,
        usage: ZERO_USAGE,
        costUsd: 0,
        promptVersion: 'settings-check',
      };
    }
    if (model.capabilities.includes('image')) {
      // Drawing a test picture costs real money; image models also answer in words, so a few words prove the
      // connection, the key and access to this exact model.
      const textual: ResolvedModel = { ...model, capabilities: [...model.capabilities, 'text'] };
      return this.generateText('story_editor', ctx, CHECK_REQUEST, {
        profile: { ...profile, role: 'story_editor', primary: textual, params: { maxOutputTokens: 64 } },
      });
    }
    return this.transcribe(
      ctx,
      { bytes: silentWav(500), mimeType: 'audio/wav', fileName: 'check.wav' },
      { profile: { ...profile, role: 'transcriber' } },
    );
  }

  /** Refuses to send images to an adapter that would silently drop them. */
  #withImages(adapter: ProviderAdapter, model: ResolvedModel, req: TextRequest): ProviderAdapter {
    if (hasImages(req) && !adapter.imageInput) {
      throw new GatewayError('capability', `${model.provider} cannot be given images or audio here`, {
        provider: model.provider,
        model: model.modelId,
      });
    }
    return adapter;
  }

  breakerState(provider: Provider, modelId: string): 'closed' | 'open' | 'half_open' {
    return this.#breakers.state(`${provider}:${modelId}`);
  }

  async #run<T>(ctx: CallContext, opts: CallOptions, plan: Plan<T>): Promise<GatewayResult<T>> {
    const profile = opts.profile ?? (await this.#config.resolveProfile(ctx.tenantId, plan.role));
    if (!profile) {
      throw new GatewayError(
        'not_configured',
        `no usable model for ${plan.role}: connect its provider in Settings › Providers, or choose another model in Settings › Model for each job`,
      );
    }
    const candidates = [profile.primary, profile.backup].filter((m): m is ResolvedModel => m !== null);
    const usable = candidates.filter(
      (m) =>
        missingCapabilities(plan.role, m.capabilities).length === 0 &&
        plan.needs.every((n) => m.capabilities.includes(n)),
    );
    if (usable.length === 0) {
      throw new GatewayError('capability', `the models set for ${plan.role} cannot do ${plan.needs.join(' and ')}`);
    }

    let lastError: GatewayError | undefined;
    let attempts = 0;
    for (const model of usable) {
      const usedBackup = model !== profile.primary;
      const adapter = this.#adapters[model.provider];
      if (!adapter) {
        lastError = new GatewayError('not_configured', `${model.provider} is not available on this server`, {
          provider: model.provider,
        });
        continue;
      }
      const budget = await this.#budget.check(ctx);
      if (!budget.allowed) throw new GatewayError('budget_exceeded', budget.reason);

      const key = `${model.provider}:${model.modelId}`;
      if (!this.#breakers.tryAcquire(key)) {
        lastError = new GatewayError(
          'circuit_open',
          `${model.provider} ${model.modelId} is failing; skipping it for now`,
          {
            provider: model.provider,
            model: model.modelId,
          },
        );
        this.#log.warn({ ...logCtx(ctx, plan.role, model), kind: 'circuit_open' }, 'model skipped');
        continue;
      }

      const settings = this.#settings(profile, model, plan.maxOutputTokens);
      for (let attempt = 0; ; attempt++) {
        attempts++;
        const outcome = await this.#attempt(ctx, plan, adapter, model, settings, { usedBackup, attempt });
        if (outcome.ok) {
          this.#breakers.onSuccess(key);
          return {
            value: outcome.value,
            provider: model.provider,
            modelId: model.modelId,
            servedModel: outcome.raw.servedModel,
            usedBackup,
            attempts,
            usage: outcome.raw.usage,
            costUsd: outcome.costUsd,
            promptVersion: profile.promptVersion,
          };
        }
        const err = outcome.error;
        if (err.kind === 'cancelled' || (err.kind === 'timeout' && ctx.signal?.aborted)) throw err;
        lastError = err;
        if (outcome.local) {
          // The process is saturated: waiting here adds pressure, so the backup (if any) gets the call instead.
          this.#log.warn({ ...logCtx(ctx, plan.role, model), kind: err.kind }, 'local concurrency limit reached');
          break;
        }
        if (err.unhealthy) this.#breakers.onFailure(key);
        else this.#breakers.onNeutral(key);

        const wait =
          err.kind === 'invalid_output' && attempt >= (opts.invalidOutputRetries ?? this.#opts.maxRetries)
            ? null
            : this.#retryDelay(err, attempt);
        if (wait === null || this.#breakers.state(key) === 'open') break;
        try {
          await sleep(wait, ctx.signal);
        } catch {
          throw toGatewayError(new Error('aborted'), model, ctx.signal);
        }
      }
      if (!lastError.failover) throw lastError;
      this.#log.warn({ ...logCtx(ctx, plan.role, model), kind: lastError.kind }, 'model failed; trying the backup');
    }
    throw lastError ?? new GatewayError('not_configured', `no usable model for ${plan.role}`);
  }

  /** Null means do not retry on this model. */
  #retryDelay(err: GatewayError, attempt: number): number | null {
    if (!err.retryable || attempt >= this.#opts.maxRetries) return null;
    if (err.retryAfterMs !== undefined && err.retryAfterMs > this.#opts.maxRetryAfterMs) return null;
    return Math.max(err.retryAfterMs ?? 0, backoffDelay(attempt, this.#opts.backoff, this.#opts.random));
  }

  #settings(profile: ResolvedProfile, model: ResolvedModel, override: number | undefined): CallSettings {
    const wanted = override ?? profile.params.maxOutputTokens ?? this.#opts.defaultMaxOutputTokens;
    return {
      maxOutputTokens: model.maxOutputTokens ? Math.min(wanted, model.maxOutputTokens) : wanted,
      ...(profile.params.temperature !== undefined ? { temperature: profile.params.temperature } : {}),
      ...(profile.params.reasoningEffort ? { reasoningEffort: profile.params.reasoningEffort } : {}),
    };
  }

  async #attempt<T>(
    ctx: CallContext,
    plan: Plan<T>,
    adapter: ProviderAdapter,
    model: ResolvedModel,
    settings: CallSettings,
    meta: { usedBackup: boolean; attempt: number },
  ): Promise<
    { ok: true; value: T; raw: RawResult; costUsd: number } | { ok: false; error: GatewayError; local?: boolean }
  > {
    let release: (() => void) | undefined;
    try {
      release = await this.#limiter.acquire(model.provider, ctx.signal);
    } catch (e) {
      // Our own back-pressure, not the provider's: it must not count against the provider's circuit.
      return { ok: false, error: toGatewayError(e, model, ctx.signal), local: true };
    }

    const deadline = AbortSignal.timeout(plan.timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
    const started = this.#opts.now();
    let raw: RawResult;
    try {
      raw = await plan.call(adapter, model, settings, signal);
    } catch (e) {
      const error = toGatewayError(e, model, signal);
      this.#log.warn(
        {
          ...logCtx(ctx, plan.role, model),
          kind: error.kind,
          status: error.status,
          attempt: meta.attempt,
          latencyMs: this.#opts.now() - started,
        },
        'model call failed',
      );
      return { ok: false, error };
    } finally {
      release();
    }
    const latencyMs = this.#opts.now() - started;

    let value: T | undefined;
    let error: GatewayError | undefined;
    try {
      value = plan.interpret(raw, model);
    } catch (e) {
      error = toGatewayError(e, model, signal);
    }

    const notes = [
      meta.usedBackup ? 'backup model' : '',
      meta.attempt > 0 ? `retry ${meta.attempt}` : '',
      error ? error.kind : '',
      raw.servedModel !== model.modelId ? `served by ${raw.servedModel}` : '',
    ];
    const costUsd = await this.#meter(ctx, plan.role, model, raw.usage, latencyMs, notes);
    this.#log.info(
      {
        ...logCtx(ctx, plan.role, model),
        servedModel: raw.servedModel,
        providerRequestId: raw.requestId,
        attempt: meta.attempt,
        usedBackup: meta.usedBackup,
        latencyMs,
        inputTokens: raw.usage.inputTokens,
        cachedInputTokens: raw.usage.cachedInputTokens,
        outputTokens: raw.usage.outputTokens,
        reasoningTokens: raw.usage.reasoningTokens,
        images: raw.usage.images,
        costUsd,
        outcome: error?.kind ?? 'ok',
        // Field paths and rule messages only, never the model's text.
        ...(error?.kind === 'invalid_output' ? { detail: error.message.slice(0, 600) } : {}),
      },
      'model call',
    );
    return error ? { ok: false, error } : { ok: true, value: value as T, raw, costUsd };
  }

  /** Every response is metered, including ones we reject: the provider charged for them. */
  async #meter(
    ctx: CallContext,
    role: AgentRole,
    model: ResolvedModel,
    usage: Usage,
    latencyMs: number,
    notes: string[],
  ): Promise<number> {
    const cost = computeCost(usage, model.pricing);
    const note = [...notes, cost.priced ? '' : 'unpriced'].filter(Boolean).join('; ');
    const row: UsageRecord = {
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      shotId: ctx.shotId ?? null,
      step: ctx.step,
      role,
      provider: model.provider,
      modelId: model.modelId,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens,
      images: usage.images,
      gpuSeconds: usage.gpuSeconds,
      costUsd: cost.usd,
      latencyMs,
      note,
    };
    // Metering must not lose the creator's answer; a failure here is logged loudly for reconciliation instead.
    const results = await Promise.allSettled([
      this.#usage.record(row),
      cost.usd > 0 ? this.#budget.add(ctx, cost.usd) : Promise.resolve(),
    ]);
    for (const r of results) {
      if (r.status === 'rejected') {
        this.#log.error(
          { ...logCtx(ctx, role, model), costUsd: cost.usd, err: errorSummary(r.reason) },
          'usage metering failed',
        );
      }
    }
    return cost.usd;
  }
}

function assertFinished(raw: AdapterResult, model: ResolvedModel): void {
  const opts = { provider: model.provider, model: model.modelId, requestId: raw.requestId };
  if (raw.finish === 'refusal') throw new GatewayError('refusal', 'the model declined this request', opts);
  if (raw.finish === 'filtered') throw new GatewayError('filtered', 'the provider blocked this answer', opts);
  if (raw.finish === 'length') {
    throw new GatewayError('truncated', 'the answer hit the output limit; raise max output tokens for this job', opts);
  }
}

function parseStructured<S extends z.ZodType>(text: string, schema: S, model: ResolvedModel): z.output<S> {
  const opts = { provider: model.provider, model: model.modelId };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GatewayError('invalid_output', 'the model did not return valid JSON', opts);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    // Paths and messages only; the model's text is not repeated into logs.
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new GatewayError('invalid_output', `the answer did not match the expected shape: ${issues}`, opts);
  }
  return parsed.data;
}

function toGatewayError(e: unknown, model: ResolvedModel, signal: AbortSignal | undefined): GatewayError {
  if (isGatewayError(e)) return e;
  if (signal?.aborted) {
    const timedOut = signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
    return new GatewayError(
      timedOut ? 'timeout' : 'cancelled',
      timedOut ? 'the model did not answer in time' : 'the call was cancelled',
      {
        provider: model.provider,
        model: model.modelId,
      },
    );
  }
  return new GatewayError('server_error', `unexpected error calling ${model.provider}`, {
    provider: model.provider,
    model: model.modelId,
    cause: e,
  });
}

function logCtx(ctx: CallContext, role: AgentRole, model: ResolvedModel): object {
  return {
    requestId: ctx.requestId,
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    step: ctx.step,
    shotId: ctx.shotId ?? null,
    role,
    provider: model.provider,
    model: model.modelId,
  };
}

function errorSummary(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
