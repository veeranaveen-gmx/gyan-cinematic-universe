import type { AgentRole } from '@gcu/shared';
import type { BudgetPort, GatewayConfigPort, GatewayLogger, UsagePort, UsageRecord } from '../gateway/gateway.js';
import type {
  AdapterRequest,
  AdapterResult,
  ProviderAdapter,
  ResolvedModel,
  ResolvedProfile,
} from '../gateway/types.js';
import { ZERO_USAGE } from '../gateway/types.js';

export function model(over: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    id: 'm-primary',
    provider: 'openai',
    modelId: 'gpt-6.2-sol',
    capabilities: ['text', 'json'],
    maxOutputTokens: null,
    pricing: { inPerMTok: 2, cachedInPerMTok: 0.2, outPerMTok: 8, gpuSecond: null, imageOutPerMTok: null },
    connection: { apiKey: 'sk-test-key', baseUrl: null },
    ...over,
  };
}

export function profile(over: Partial<ResolvedProfile> = {}): ResolvedProfile {
  return {
    role: 'planner',
    primary: model(),
    backup: null,
    params: { maxOutputTokens: 1000 },
    promptVersion: 'planner@1',
    ...over,
  };
}

export function result(over: Partial<AdapterResult> = {}): AdapterResult {
  return {
    text: 'hello',
    finish: 'stop',
    servedModel: 'gpt-6.2-sol',
    requestId: 'req_1',
    usage: { ...ZERO_USAGE, inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500 },
    ...over,
  };
}

type Step = AdapterResult | Error;

/** An adapter that plays back a script of results or errors, one per call. */
export class ScriptedAdapter implements ProviderAdapter {
  readonly calls: AdapterRequest[] = [];
  constructor(
    readonly provider: ProviderAdapter['provider'],
    private readonly script: Step[],
  ) {}
  listModels(): Promise<never[]> {
    return Promise.resolve([]);
  }
  generate(_conn: unknown, req: AdapterRequest): Promise<AdapterResult> {
    this.calls.push(req);
    const step = this.script.shift();
    if (!step) return Promise.reject(new Error('script exhausted'));
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
  }
}

export class MemoryPorts implements GatewayConfigPort, BudgetPort, UsagePort {
  rows: UsageRecord[] = [];
  spent = 0;
  limitUsd = Infinity;
  constructor(public profileFor: (role: AgentRole) => ResolvedProfile | null) {}
  resolveProfile(_tenantId: string, role: AgentRole): Promise<ResolvedProfile | null> {
    return Promise.resolve(this.profileFor(role));
  }
  check(): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    return Promise.resolve(
      this.spent >= this.limitUsd ? { allowed: false, reason: 'monthly budget reached' } : { allowed: true },
    );
  }
  add(_ctx: unknown, usd: number): Promise<void> {
    this.spent += usd;
    return Promise.resolve();
  }
  record(row: UsageRecord): Promise<void> {
    this.rows.push(row);
    return Promise.resolve();
  }
}

export const silentLogger: GatewayLogger & { lines: Array<{ level: string; msg: string; obj: object }> } = {
  lines: [],
  info(obj, msg) {
    this.lines.push({ level: 'info', msg, obj });
  },
  warn(obj, msg) {
    this.lines.push({ level: 'warn', msg, obj });
  },
  error(obj, msg) {
    this.lines.push({ level: 'error', msg, obj });
  },
};

export const ctx = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  projectId: null,
  step: 'plan_scene',
  shotId: 'S01_SH01',
  requestId: 'r-1',
};

/** Records fetch calls and answers them from a queue. */
export function fetchStub(responses: Array<Response | Error>): {
  calls: Array<{ url: string; init: RequestInit }>;
  fn: typeof fetch;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = ((input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init });
    const next = responses.shift();
    if (!next) return Promise.reject(new Error('no stubbed response left'));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }) as typeof fetch;
  return { calls, fn };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
