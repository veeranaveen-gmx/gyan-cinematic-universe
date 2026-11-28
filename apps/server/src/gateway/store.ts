import type {
  BudgetPort,
  CallContext,
  GatewayConfigPort,
  GatewayLogger,
  ResolvedModel,
  ResolvedProfile,
  UsagePort,
  UsageRecord,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import { Budget, CallParams, RECOMMENDED_BUDGET, type AgentRole } from '@gcu/shared';
import {
  connectionOf,
  connectionsByProvider,
  effectiveModels,
  effectiveProfiles,
  modelKey,
  resolvedModel,
  type ModelRow,
} from '../settings/catalog.js';
import { TtlCache } from './ttl-cache.js';

export interface StoreOptions {
  /** How long resolved profiles, decrypted keys and budgets are reused before re-reading (KICKOFF.md: up to 60 s). */
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/** UTC calendar month, the budget period. */
export function monthKey(at: Date): string {
  return at.toISOString().slice(0, 7);
}

/**
 * The gateway's view of Postgres: role profiles with decrypted keys, the budget guard on `spend_counters`,
 * and the usage log. Reads are cached per process; Settings writes invalidate this process at once,
 * and other processes within the TTL.
 */
export class PrismaGatewayStore implements GatewayConfigPort, BudgetPort, UsagePort {
  readonly #profiles: TtlCache<ResolvedProfile | null>;
  readonly #budgets: TtlCache<Budget>;
  readonly #now: () => number;

  constructor(
    private readonly db: Db,
    private readonly appSecret: Buffer,
    private readonly log: GatewayLogger,
    opts: StoreOptions = {},
  ) {
    const ttl = opts.ttlMs ?? 60_000;
    const max = opts.maxEntries ?? 50_000;
    this.#now = opts.now ?? Date.now;
    this.#profiles = new TtlCache(ttl, max, this.#now);
    this.#budgets = new TtlCache(ttl, max, this.#now);
  }

  /** Call after any Settings write for the workspace. */
  invalidate(tenantId: string): void {
    const prefix = `${tenantId}:`;
    this.#profiles.deleteWhere((k) => k.startsWith(prefix));
    this.#budgets.deleteWhere((k) => k.startsWith(prefix));
  }

  resolveProfile(tenantId: string, role: AgentRole): Promise<ResolvedProfile | null> {
    return this.#profiles.get(`${tenantId}:${role}`, () => this.#loadProfile(tenantId, role));
  }

  async #loadProfile(tenantId: string, role: AgentRole): Promise<ResolvedProfile | null> {
    const [profiles, models, connections] = await Promise.all([
      effectiveProfiles(this.db, tenantId),
      effectiveModels(this.db, tenantId),
      connectionsByProvider(this.db, tenantId),
    ]);
    const profile = profiles.get(role);
    if (!profile) return null;

    const byId = new Map(models.map((m) => [m.id, m]));
    const byKey = new Map(models.map((m) => [modelKey(m), m]));
    // A profile may point at a platform row the workspace has since overridden (e.g. to set prices).
    const effective = async (id: string | null): Promise<ModelRow | null> => {
      if (!id) return null;
      const direct = byId.get(id);
      if (direct) return direct;
      const row = await this.db.model.findUnique({ where: { id } });
      return row ? (byKey.get(modelKey(row)) ?? null) : null;
    };
    const usable = (row: ModelRow | null): ResolvedModel | null => {
      if (!row?.enabled) return null;
      const conn = connections.get(row.provider);
      if (!conn || conn.status === 'paused') return null;
      // An Ollama server without a key is valid; hosted providers need one.
      if (!conn.apiKeyEncrypted && row.provider !== 'ollama') return null;
      return resolvedModel(row, connectionOf(conn, this.appSecret));
    };

    const primary = usable(await effective(profile.primaryModelId));
    const backup = usable(await effective(profile.backupModelId));
    const chosen = primary ?? backup;
    if (!chosen) return null;
    const params = CallParams.safeParse(profile.params);
    return {
      role,
      primary: chosen,
      backup: primary ? backup : null,
      params: params.success ? params.data : {},
      promptVersion: profile.promptVersion,
    };
  }

  #budget(tenantId: string): Promise<Budget> {
    return this.#budgets.get(`${tenantId}:budget`, async () => {
      const row = await this.db.workspaceSettings.findUnique({ where: { tenantId } });
      const parsed = Budget.safeParse(row?.budget);
      return parsed.success ? parsed.data : RECOMMENDED_BUDGET;
    });
  }

  async check(ctx: CallContext): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    const budget = await this.#budget(ctx.tenantId);
    const month = monthKey(new Date(this.#now()));
    const rows = await this.db.spendCounter.findMany({
      where: {
        tenantId: ctx.tenantId,
        OR: [
          { scope: 'month', scopeKey: month },
          ...(ctx.projectId ? [{ scope: 'project' as const, scopeKey: ctx.projectId }] : []),
        ],
      },
    });
    const spent = (scope: 'month' | 'project') => rows.find((r) => r.scope === scope)?.spentUsd.toNumber() ?? 0;
    if (spent('month') >= budget.monthlyUsd) {
      return {
        allowed: false,
        reason: `The workspace reached its monthly AI budget of $${budget.monthlyUsd}. Raise it in Settings › Budget.`,
      };
    }
    if (ctx.projectId && spent('project') >= budget.perProjectUsd) {
      return {
        allowed: false,
        reason: `This project reached its AI budget of $${budget.perProjectUsd}. Raise it in Settings › Budget.`,
      };
    }
    return { allowed: true };
  }

  /** One atomic statement adds the cost to the month and project counters, so concurrent calls never lose spend. */
  async add(ctx: CallContext, usd: number): Promise<void> {
    if (!(usd > 0)) return;
    const month = monthKey(new Date(this.#now()));
    const amount = new Prisma.Decimal(usd.toFixed(8));
    const values = [Prisma.sql`(${ctx.tenantId}::uuid, 'month'::"SpendScope", ${month}, ${amount}, now())`];
    if (ctx.projectId) {
      values.push(Prisma.sql`(${ctx.tenantId}::uuid, 'project'::"SpendScope", ${ctx.projectId}, ${amount}, now())`);
    }
    const rows = await this.db.$queryRaw<Array<{ scope: string; spent_usd: Prisma.Decimal }>>`
      INSERT INTO spend_counters (tenant_id, scope, scope_key, spent_usd, updated_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (tenant_id, scope, scope_key)
      DO UPDATE SET spent_usd = spend_counters.spent_usd + EXCLUDED.spent_usd, updated_at = now()
      RETURNING scope::text, spent_usd`;

    const monthTotal = rows.find((r) => r.scope === 'month')?.spent_usd.toNumber();
    if (monthTotal !== undefined) {
      const budget = await this.#budget(ctx.tenantId);
      const threshold = (budget.monthlyUsd * budget.alertPercent) / 100;
      if (monthTotal >= threshold && monthTotal - usd < threshold) {
        this.log.warn(
          { tenantId: ctx.tenantId, monthUsd: monthTotal, alertPercent: budget.alertPercent },
          'budget alert threshold crossed',
        );
      }
    }
  }

  async record(row: UsageRecord): Promise<void> {
    await this.db.usageEvent.create({
      data: {
        tenantId: row.tenantId,
        projectId: row.projectId,
        shotId: row.shotId,
        step: row.step,
        role: row.role,
        provider: row.provider,
        modelId: row.modelId,
        inputTokens: row.inputTokens,
        cachedInputTokens: row.cachedInputTokens,
        outputTokens: row.outputTokens,
        images: row.images,
        gpuSeconds: new Prisma.Decimal(row.gpuSeconds.toFixed(3)),
        costUsd: new Prisma.Decimal(row.costUsd.toFixed(6)),
        latencyMs: row.latencyMs,
        note: row.note,
      },
    });
  }
}
