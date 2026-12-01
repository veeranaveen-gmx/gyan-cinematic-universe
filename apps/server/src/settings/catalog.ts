import type { ModelPricing, ProviderConnection, ResolvedModel } from '@gcu/core';
import type { Db, Prisma } from '@gcu/db';
import { Capability, type AgentRole, type Provider } from '@gcu/shared';
import { decryptSecret } from '@gcu/shared/server';
import { z } from 'zod';

export type ModelRow = Prisma.ModelGetPayload<object>;
export type ProfileRow = Prisma.AgentProfileGetPayload<object>;
export type ConnectionRow = Prisma.ProviderConnectionGetPayload<object>;

/**
 * Global rows (tenant_id NULL) are the platform catalogue; a workspace's own row for the same provider and model,
 * or for the same role, overrides it. Settings only ever writes workspace rows.
 */
export function modelKey(m: { provider: string; modelId: string }): string {
  return `${m.provider}:${m.modelId}`;
}

export async function effectiveModels(db: Db, tenantId: string): Promise<ModelRow[]> {
  const rows = await db.model.findMany({
    where: { OR: [{ tenantId }, { tenantId: null }] },
    orderBy: [{ provider: 'asc' }, { modelId: 'asc' }],
  });
  const byKey = new Map<string, ModelRow>();
  const global = new Map<string, ModelRow>();
  for (const row of rows) {
    if (row.tenantId === null) global.set(modelKey(row), row);
    const existing = byKey.get(modelKey(row));
    if (!existing || (existing.tenantId === null && row.tenantId !== null)) byKey.set(modelKey(row), row);
  }
  // A workspace copy (found by discovery before the catalogue listed the model) keeps the catalogue's prices for any
  // price it does not set itself, so its calls are never counted as unpriced.
  return [...byKey.values()].map((row) => {
    const g = row.tenantId === null ? undefined : global.get(modelKey(row));
    if (!g) return row;
    return {
      ...row,
      priceInPerMtok: row.priceInPerMtok ?? g.priceInPerMtok,
      priceCachedInPerMtok: row.priceCachedInPerMtok ?? g.priceCachedInPerMtok,
      priceOutPerMtok: row.priceOutPerMtok ?? g.priceOutPerMtok,
      priceImageOutPerMtok: row.priceImageOutPerMtok ?? g.priceImageOutPerMtok,
      priceImageInPerMtok: row.priceImageInPerMtok ?? g.priceImageInPerMtok,
      gpuSecondPrice: row.gpuSecondPrice ?? g.gpuSecondPrice,
    };
  });
}

export async function effectiveProfiles(db: Db, tenantId: string): Promise<Map<AgentRole, ProfileRow>> {
  const rows = await db.agentProfile.findMany({ where: { OR: [{ tenantId }, { tenantId: null }] } });
  const out = new Map<AgentRole, ProfileRow>();
  for (const row of rows) {
    const existing = out.get(row.role);
    if (!existing || (existing.tenantId === null && row.tenantId !== null)) out.set(row.role, row);
  }
  return out;
}

const Capabilities = z.array(Capability);

export function capabilitiesOf(row: ModelRow): Capability[] {
  const parsed = Capabilities.safeParse(row.capabilities);
  return parsed.success ? parsed.data : [];
}

function num(d: Prisma.Decimal | null): number | null {
  return d === null ? null : d.toNumber();
}

export function pricingOf(row: ModelRow): ModelPricing {
  return {
    inPerMTok: num(row.priceInPerMtok),
    cachedInPerMTok: num(row.priceCachedInPerMtok),
    outPerMTok: num(row.priceOutPerMtok),
    gpuSecond: num(row.gpuSecondPrice),
    imageOutPerMTok: num(row.priceImageOutPerMtok),
    imageInPerMTok: num(row.priceImageInPerMtok),
  };
}

/** Unpriced means cost per shot would read low: a token model without token prices, or a local model without a GPU price. */
export function isUnpriced(row: ModelRow): boolean {
  const p = pricingOf(row);
  if (row.provider === 'ollama') return p.gpuSecond === null && (p.inPerMTok === null || p.outPerMTok === null);
  // A model that draws must also price its image tokens, or cost per final image reads low.
  if (capabilitiesOf(row).includes('image') && p.imageOutPerMTok === null) return true;
  return p.inPerMTok === null || p.outPerMTok === null;
}

export function connectionOf(row: ConnectionRow, appSecret: Buffer): ProviderConnection {
  return {
    apiKey: row.apiKeyEncrypted ? decryptSecret(row.apiKeyEncrypted, appSecret) : null,
    baseUrl: row.baseUrl,
  };
}

export function resolvedModel(row: ModelRow, conn: ProviderConnection): ResolvedModel {
  return {
    id: row.id,
    provider: row.provider as Provider,
    modelId: row.modelId,
    capabilities: capabilitiesOf(row),
    maxOutputTokens: row.maxOutputTokens,
    pricing: pricingOf(row),
    connection: conn,
  };
}

export function modelView(row: ModelRow, connections: ReadonlyMap<string, ConnectionRow>) {
  const conn = connections.get(row.provider);
  const p = pricingOf(row);
  return {
    id: row.id,
    provider: row.provider,
    modelId: row.modelId,
    capabilities: capabilitiesOf(row),
    contextTokens: row.contextTokens,
    maxOutputTokens: row.maxOutputTokens,
    priceInPerMTok: p.inPerMTok,
    priceCachedInPerMTok: p.cachedInPerMTok,
    priceOutPerMTok: p.outPerMTok,
    gpuSecondPrice: p.gpuSecond,
    priceImageOutPerMTok: p.imageOutPerMTok,
    enabled: row.enabled,
    unpriced: isUnpriced(row),
    scope: row.tenantId === null ? ('platform' as const) : ('workspace' as const),
    providerStatus: conn ? conn.status : ('not_connected' as const),
  };
}
export type ModelView = ReturnType<typeof modelView>;

export async function connectionsByProvider(db: Db, tenantId: string): Promise<Map<string, ConnectionRow>> {
  const rows = await db.providerConnection.findMany({ where: { tenantId } });
  return new Map(rows.map((r) => [r.provider, r]));
}
