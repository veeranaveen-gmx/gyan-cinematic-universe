import {
  isGatewayError,
  parseVertexCredential,
  vertexEndpoint,
  vertexKeyLabel,
  type CallContext,
  type DiscoveredModel,
  type ModelGateway,
  type ResolvedModel,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import {
  AgentRole,
  Budget,
  CallParams,
  Capability,
  HexColor,
  NonEmpty,
  Provider,
  RECOMMENDED_BUDGET,
  RECOMMENDED_DEFAULTS,
  WorkspaceDefaults,
} from '@gcu/shared';
import { encryptSecret, keyLast4 } from '@gcu/shared/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorFor, requireAdmin, requireOwner, type Actor } from '../actor.js';
import { monthKey, type PrismaGatewayStore } from '../gateway/store.js';
import { HttpProblem, parseBody } from '../problems.js';
import { checkBaseUrl } from './base-url.js';
import {
  capabilitiesOf,
  connectionOf,
  connectionsByProvider,
  effectiveModels,
  effectiveProfiles,
  modelKey,
  modelView,
  resolvedModel,
  type ConnectionRow,
  type ModelRow,
} from './catalog.js';
import { PROVIDER_NAMES, roleNeeds, roleProblems } from './guard.js';

export interface SettingsDeps {
  db: Db;
  appSecret: Buffer;
  gateway: ModelGateway;
  store: PrismaGatewayStore;
  /** DNS lookup for base-URL checks; replaced in tests. */
  resolveHost?: (host: string) => Promise<string[]>;
}

const HOSTED: ReadonlySet<Provider> = new Set(['openai', 'anthropic', 'gemini', 'vertex']);
/** Errors that mean the key or address is wrong, so nothing is saved. Anything else may be temporary. */
const REJECTING_KINDS = new Set(['auth', 'permission', 'not_found', 'bad_request', 'not_configured']);

const ProviderParam = z.object({ provider: Provider });
const IdParam = z.object({ id: z.string().uuid() });

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const ProfilePatch = z
  .object({
    displayName: NonEmpty.max(80),
    jobTitle: z.string().trim().max(80),
    avatarColor: HexColor,
    timeZone: NonEmpty.refine(validTimeZone, 'choose a time zone from the list'),
  })
  .partial()
  .strict();

const WorkspacePatch = z.object({ name: NonEmpty.max(80) }).strict();

const ConnectBody = z
  .object({
    // Vertex AI takes a service account's JSON key file (about 2.4 kB); the others take a short key.
    apiKey: z.string().trim().min(8, 'this does not look like an API key').max(10_000).optional(),
    baseUrl: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

const PauseBody = z.object({ paused: z.boolean() }).strict();

const Price = z.number().min(0).max(100_000).nullable();
const ModelPatch = z
  .object({
    enabled: z.boolean(),
    priceInPerMTok: Price,
    priceCachedInPerMTok: Price,
    priceOutPerMTok: Price,
    gpuSecondPrice: Price,
    priceImageOutPerMTok: Price,
    capabilities: z.array(Capability).min(1),
  })
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'send at least one field to change');

const RolesBody = z
  .object({
    roles: z
      .array(
        z
          .object({
            role: AgentRole,
            primaryModelId: z.string().uuid(),
            backupModelId: z.string().uuid().nullable(),
            params: CallParams.prefault({}),
          })
          .strict(),
      )
      .min(1)
      .refine((rs) => new Set(rs.map((r) => r.role)).size === rs.length, 'each role may appear once'),
  })
  .strict();

function dec(n: number | null | undefined): Prisma.Decimal | null | undefined {
  return n === undefined ? undefined : n === null ? null : new Prisma.Decimal(n);
}

function connectionView(provider: Provider, row: ConnectionRow | undefined) {
  return {
    provider,
    name: PROVIDER_NAMES[provider],
    status: row?.status ?? 'not_connected',
    keyLast4: row?.keyLast4 ?? null,
    baseUrl: row?.baseUrl ?? null,
    lastTestedAt: row?.lastTestedAt?.toISOString() ?? null,
    lastError: row?.lastError ?? null,
  };
}

async function audit(tx: Prisma.TransactionClient, actor: Actor, action: string, target: string, diff: object) {
  await tx.auditLog.create({
    data: { tenantId: actor.tenantId, actorId: actor.userId, action, target, diff: diff as Prisma.InputJsonValue },
  });
}

function settingsCtx(actor: Actor, request: FastifyRequest): CallContext {
  return { tenantId: actor.tenantId, projectId: null, step: 'settings_test', requestId: request.id };
}

function gatewayMessage(e: unknown): { code: string; message: string } {
  return isGatewayError(e)
    ? { code: e.kind, message: e.message }
    : { code: 'internal_error', message: 'unexpected error' };
}

/** Settings API (KICKOFF.md section 8). Every write is audit-logged and refreshes this process's gateway cache. */
export function settingsRoutes(deps: SettingsDeps) {
  const { db, appSecret, gateway, store } = deps;

  async function meView(actor: Actor) {
    const user = await db.user.findUniqueOrThrow({ where: { id: actor.userId }, include: { tenant: true } });
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      displayName: user.displayName,
      jobTitle: user.jobTitle,
      avatarColor: user.avatarColor,
      timeZone: user.timeZone,
      workspace: { id: user.tenant.id, name: user.tenant.name },
    };
  }

  async function rolesView(tenantId: string) {
    const [profiles, models, connections] = await Promise.all([
      effectiveProfiles(db, tenantId),
      effectiveModels(db, tenantId),
      connectionsByProvider(db, tenantId),
    ]);
    const lookup = await modelLookup(
      models,
      [...profiles.values()].flatMap((p) => [p.primaryModelId, p.backupModelId]),
    );
    return AgentRole.options.map((role) => {
      const p = profiles.get(role);
      const primary = lookup(p?.primaryModelId ?? null);
      const backup = lookup(p?.backupModelId ?? null);
      const params = CallParams.safeParse(p?.params ?? {});
      const parsedParams = params.success ? params.data : {};
      return {
        role,
        needs: roleNeeds(role),
        primaryModelId: primary?.id ?? null,
        backupModelId: backup?.id ?? null,
        params: parsedParams,
        promptVersion: p?.promptVersion ?? null,
        scope: p ? (p.tenantId === null ? 'platform' : 'workspace') : null,
        problems: roleProblems({ role, primary, backup, maxOutputTokens: parsedParams.maxOutputTokens }, connections),
      };
    });
  }

  /** Maps any model id (including a platform row the workspace has overridden) to its effective row. */
  async function modelLookup(models: ModelRow[], ids: Array<string | null>) {
    const byId = new Map(models.map((m) => [m.id, m]));
    const byKey = new Map(models.map((m) => [modelKey(m), m]));
    const unknown = ids.filter((id): id is string => !!id && !byId.has(id));
    const extra = unknown.length ? await db.model.findMany({ where: { id: { in: unknown } } }) : [];
    for (const row of extra) {
      const effective = byKey.get(modelKey(row));
      if (effective) byId.set(row.id, effective);
    }
    return (id: string | null): ModelRow | null => (id ? (byId.get(id) ?? null) : null);
  }

  async function discover(provider: Provider, conn: { apiKey: string | null; baseUrl: string | null }) {
    try {
      return { models: await gateway.discover(provider, conn), error: null };
    } catch (e) {
      return { models: [] as DiscoveredModel[], error: e };
    }
  }

  /** New workspace rows for discovered models that neither the workspace nor the platform catalogue has yet. */
  async function saveDiscovered(
    tx: Prisma.TransactionClient,
    tenantId: string,
    provider: Provider,
    found: DiscoveredModel[],
  ) {
    if (found.length === 0) return 0;
    const existing = await tx.model.findMany({
      where: { provider, modelId: { in: found.map((m) => m.modelId) }, OR: [{ tenantId }, { tenantId: null }] },
      select: { modelId: true },
    });
    const known = new Set(existing.map((m) => m.modelId));
    const fresh = found.filter((m) => !known.has(m.modelId));
    if (fresh.length === 0) return 0;
    const res = await tx.model.createMany({
      data: fresh.map((m) => ({
        tenantId,
        provider,
        modelId: m.modelId,
        capabilities: m.capabilities,
        contextTokens: m.contextTokens,
        maxOutputTokens: m.maxOutputTokens,
      })),
      // Another request may have added the same model meanwhile; the partial unique index settles it.
      skipDuplicates: true,
    });
    return res.count;
  }

  return async function register(app: FastifyInstance): Promise<void> {
    // ---- Profile and workspace ----
    app.get('/v1/me', async (request) => meView(actorFor(request)));

    app.patch('/v1/me', async (request) => {
      const actor = actorFor(request);
      const patch = parseBody(ProfilePatch, request.body);
      await db.$transaction(async (tx) => {
        const before = await tx.user.findUniqueOrThrow({ where: { id: actor.userId } });
        await tx.user.update({ where: { id: actor.userId }, data: patch });
        const changed = Object.fromEntries(
          Object.keys(patch).map((k) => [
            k,
            { from: before[k as keyof typeof patch], to: patch[k as keyof typeof patch] },
          ]),
        );
        await audit(tx, actor, 'profile.update', `user:${actor.userId}`, changed);
      });
      return meView(actor);
    });

    app.patch('/v1/settings/workspace', async (request) => {
      const actor = actorFor(request);
      requireOwner(actor);
      const { name } = parseBody(WorkspacePatch, request.body);
      const tenant = await db.$transaction(async (tx) => {
        const before = await tx.tenant.findUniqueOrThrow({ where: { id: actor.tenantId } });
        const after = await tx.tenant.update({ where: { id: actor.tenantId }, data: { name } });
        await audit(tx, actor, 'workspace.update', `tenant:${actor.tenantId}`, {
          name: { from: before.name, to: name },
        });
        return after;
      });
      return { id: tenant.id, name: tenant.name };
    });

    // ---- Providers ----
    app.get('/v1/settings/providers', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const connections = await connectionsByProvider(db, actor.tenantId);
      return { providers: Provider.options.map((p) => connectionView(p, connections.get(p))) };
    });

    app.put('/v1/settings/providers/:provider', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { provider } = parseBody(ProviderParam, request.params);
      const body = parseBody(ConnectBody, request.body);
      const existing = await db.providerConnection.findUnique({
        where: { tenantId_provider: { tenantId: actor.tenantId, provider } },
      });
      const current = existing ? connectionOf(existing, appSecret) : { apiKey: null, baseUrl: null };
      const apiKey = body.apiKey ?? current.apiKey;
      if (HOSTED.has(provider) && !apiKey) {
        throw new HttpProblem(
          422,
          'api_key_required',
          provider === 'vertex'
            ? 'Choose how Vertex AI signs in: the server’s own Google identity, or a service account key'
            : `Enter your ${PROVIDER_NAMES[provider]} API key`,
        );
      }
      if (provider === 'vertex' && apiKey) {
        try {
          parseVertexCredential(apiKey);
        } catch (e) {
          throw new HttpProblem(422, 'invalid_key', 'Vertex AI cannot sign in with this', gatewayMessage(e).message);
        }
      }
      if (provider !== 'vertex' && apiKey && apiKey.length > 1000) {
        throw new HttpProblem(
          422,
          'invalid_key',
          'This does not look like an API key',
          'API keys are under 1,000 characters',
        );
      }
      const baseUrl =
        body.baseUrl === undefined
          ? current.baseUrl
          : body.baseUrl === null
            ? null
            : await checkBaseUrl(provider, body.baseUrl, deps.resolveHost);
      if (provider === 'vertex' && baseUrl) {
        try {
          vertexEndpoint(baseUrl);
        } catch (e) {
          throw new HttpProblem(
            422,
            'invalid_base_url',
            'This server address cannot be used',
            gatewayMessage(e).message,
          );
        }
      }

      const { models, error } = await discover(provider, { apiKey, baseUrl });
      if (error && isGatewayError(error) && REJECTING_KINDS.has(error.kind)) {
        throw new HttpProblem(
          422,
          'provider_rejected',
          `${PROVIDER_NAMES[provider]} did not accept these details`,
          error.message,
        );
      }
      const status = error ? 'error' : 'connected';
      const lastError = error ? gatewayMessage(error).message : null;

      const { row, added } = await db.$transaction(async (tx) => {
        const data = {
          baseUrl,
          apiKeyEncrypted: apiKey ? encryptSecret(apiKey, appSecret) : null,
          // A key file's last characters are boilerplate; Vertex shows the end of the key's own ID instead.
          keyLast4: apiKey ? (provider === 'vertex' ? vertexKeyLabel(apiKey) : keyLast4(apiKey)) : null,
          status,
          lastTestedAt: new Date(),
          lastError,
        } as const;
        const saved = await tx.providerConnection.upsert({
          where: { tenantId_provider: { tenantId: actor.tenantId, provider } },
          create: { tenantId: actor.tenantId, provider, ...data },
          update: data,
        });
        const count = await saveDiscovered(tx, actor.tenantId, provider, models);
        await audit(tx, actor, existing ? 'provider.update' : 'provider.connect', `provider:${provider}`, {
          keyLast4: { from: existing?.keyLast4 ?? null, to: saved.keyLast4 },
          keyReplaced: body.apiKey !== undefined,
          baseUrl: { from: existing?.baseUrl ?? null, to: saved.baseUrl },
          status,
          modelsFound: models.length,
        });
        return { row: saved, added: count };
      });
      store.invalidate(actor.tenantId);
      request.log.info({ provider, status, modelsFound: models.length, modelsAdded: added }, 'provider saved');
      return { provider: connectionView(provider, row), modelsFound: models.length, modelsAdded: added };
    });

    app.post('/v1/settings/providers/:provider/test', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { provider } = parseBody(ProviderParam, request.params);
      const row = await db.providerConnection.findUnique({
        where: { tenantId_provider: { tenantId: actor.tenantId, provider } },
      });
      if (!row) throw new HttpProblem(404, 'not_connected', `${PROVIDER_NAMES[provider]} is not connected`);
      const conn = connectionOf(row, appSecret);
      const started = Date.now();

      const { models: found, error: listError } = await discover(provider, conn);
      let checked: string | null = null;
      let costUsd = 0;
      let error = listError ? gatewayMessage(listError) : null;
      if (!error) {
        const target = await pickCheckModel(actor.tenantId, provider, found);
        if (target) {
          checked = target.modelId;
          try {
            const res = await gateway.checkModel(settingsCtx(actor, request), resolvedModel(target, conn));
            costUsd = res.costUsd;
          } catch (e) {
            error = gatewayMessage(e);
          }
        }
      }
      const saved = await db.$transaction(async (tx) => {
        const updated = await tx.providerConnection.update({
          where: { id: row.id },
          data: {
            // A paused provider stays paused; the test only reports.
            status: row.status === 'paused' ? 'paused' : error ? 'error' : 'connected',
            lastTestedAt: new Date(),
            lastError: error?.message ?? null,
          },
        });
        await saveDiscovered(tx, actor.tenantId, provider, found);
        await audit(tx, actor, 'provider.test', `provider:${provider}`, { ok: !error, checkedModel: checked });
        return updated;
      });
      store.invalidate(actor.tenantId);
      return {
        ok: !error,
        provider: connectionView(provider, saved),
        modelsFound: found.length,
        checkedModel: checked,
        latencyMs: Date.now() - started,
        costUsd,
        error,
      };
    });

    /** The model a provider test exercises: one a role already uses, else the first that can do structured output. */
    async function pickCheckModel(
      tenantId: string,
      provider: Provider,
      found: DiscoveredModel[],
    ): Promise<ModelRow | null> {
      const [profiles, models] = await Promise.all([effectiveProfiles(db, tenantId), effectiveModels(db, tenantId)]);
      const lookup = await modelLookup(
        models,
        [...profiles.values()].map((p) => p.primaryModelId),
      );
      // A model that answers in words first: the check then costs a few tokens, and an image-only model (GPT Image
      // has no text endpoint) is never asked to chat.
      const inUse = [...profiles.values()]
        .map((p) => lookup(p.primaryModelId))
        .filter((m): m is ModelRow => m?.provider === provider);
      const speaks = (m: ModelRow) => capabilitiesOf(m).some((c) => c === 'json' || c === 'text');
      const used = inUse.find(speaks) ?? inUse[0];
      if (used) return used;
      const ofProvider = models.filter((m) => m.provider === provider);
      const pick = (cap: Capability) =>
        found.find((d) => d.capabilities.includes(cap) && ofProvider.some((m) => m.modelId === d.modelId));
      const chosen = pick('json') ?? pick('text') ?? pick('audio');
      return chosen ? (ofProvider.find((m) => m.modelId === chosen.modelId) ?? null) : null;
    }

    app.patch('/v1/settings/providers/:provider', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { provider } = parseBody(ProviderParam, request.params);
      const { paused } = parseBody(PauseBody, request.body);
      const row = await db.$transaction(async (tx) => {
        const existing = await tx.providerConnection.findUnique({
          where: { tenantId_provider: { tenantId: actor.tenantId, provider } },
        });
        if (!existing) throw new HttpProblem(404, 'not_connected', `${PROVIDER_NAMES[provider]} is not connected`);
        const status = paused ? 'paused' : existing.lastError ? 'error' : 'connected';
        const updated = await tx.providerConnection.update({ where: { id: existing.id }, data: { status } });
        await audit(tx, actor, paused ? 'provider.pause' : 'provider.resume', `provider:${provider}`, {
          status: { from: existing.status, to: status },
        });
        return updated;
      });
      store.invalidate(actor.tenantId);
      return { provider: connectionView(provider, row) };
    });

    app.delete('/v1/settings/providers/:provider', async (request, reply) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { provider } = parseBody(ProviderParam, request.params);
      await db.$transaction(async (tx) => {
        const res = await tx.providerConnection.deleteMany({ where: { tenantId: actor.tenantId, provider } });
        if (res.count > 0) await audit(tx, actor, 'provider.disconnect', `provider:${provider}`, { keyDeleted: true });
      });
      store.invalidate(actor.tenantId);
      return reply.status(204).send();
    });

    // ---- Models ----
    app.get('/v1/settings/models', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const [models, connections] = await Promise.all([
        effectiveModels(db, actor.tenantId),
        connectionsByProvider(db, actor.tenantId),
      ]);
      return { models: models.map((m) => modelView(m, connections)) };
    });

    app.patch('/v1/settings/models/:id', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { id } = parseBody(IdParam, request.params);
      const patch = parseBody(ModelPatch, request.body);
      const data = {
        enabled: patch.enabled,
        priceInPerMtok: dec(patch.priceInPerMTok),
        priceCachedInPerMtok: dec(patch.priceCachedInPerMTok),
        priceOutPerMtok: dec(patch.priceOutPerMTok),
        gpuSecondPrice: dec(patch.gpuSecondPrice),
        priceImageOutPerMtok: dec(patch.priceImageOutPerMTok),
        capabilities: patch.capabilities,
      };
      const saved = await db.$transaction(async (tx) => {
        const row = await tx.model.findFirst({ where: { id, OR: [{ tenantId: actor.tenantId }, { tenantId: null }] } });
        if (!row) throw new HttpProblem(404, 'not_found', 'Model not found');
        let target = row;
        if (row.tenantId === null) {
          // Platform rows are shared: the workspace gets its own copy, which then overrides the platform row.
          const own = await tx.model.findFirst({
            where: { tenantId: actor.tenantId, provider: row.provider, modelId: row.modelId },
          });
          const { id: _id, tenantId: _t, discoveredAt: _d, ...copy } = row;
          target =
            own ??
            (await tx.model.create({
              data: { ...copy, tenantId: actor.tenantId, capabilities: copy.capabilities as Prisma.InputJsonValue },
            }));
        }
        const updated = await tx.model.update({ where: { id: target.id }, data });
        await audit(tx, actor, 'model.update', `model:${row.provider}:${row.modelId}`, patch);
        return updated;
      });
      store.invalidate(actor.tenantId);
      return modelView(saved, await connectionsByProvider(db, actor.tenantId));
    });

    // ---- Model for each job ----
    app.get('/v1/settings/roles', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      return { roles: await rolesView(actor.tenantId) };
    });

    app.put('/v1/settings/roles', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { roles } = parseBody(RolesBody, request.body);
      const [models, connections, profiles] = await Promise.all([
        effectiveModels(db, actor.tenantId),
        connectionsByProvider(db, actor.tenantId),
        effectiveProfiles(db, actor.tenantId),
      ]);
      const lookup = await modelLookup(
        models,
        roles.flatMap((r) => [r.primaryModelId, r.backupModelId]),
      );
      const errors = roles
        .map((r) => ({
          role: r.role,
          problems: roleProblems(
            {
              role: r.role,
              primary: lookup(r.primaryModelId),
              backup: r.backupModelId ? lookup(r.backupModelId) : null,
              maxOutputTokens: r.params.maxOutputTokens,
            },
            connections,
          ),
        }))
        .concat(
          roles
            .filter((r) => r.backupModelId && !lookup(r.backupModelId))
            .map((r) => ({ role: r.role, problems: ['Choose a backup model from the list'] })),
        )
        .filter((e) => e.problems.length > 0);
      if (errors.length > 0) {
        throw new HttpProblem(422, 'capability_guard', 'Some jobs cannot run on the chosen models', undefined, errors);
      }

      await db.$transaction(async (tx) => {
        for (const r of roles) {
          const primaryId = lookup(r.primaryModelId)!.id;
          const backupId = r.backupModelId ? lookup(r.backupModelId)!.id : null;
          const before = profiles.get(r.role);
          const data = {
            primaryModelId: primaryId,
            backupModelId: backupId,
            params: r.params as Prisma.InputJsonValue,
          };
          const own = await tx.agentProfile.findFirst({ where: { tenantId: actor.tenantId, role: r.role } });
          if (own) await tx.agentProfile.update({ where: { id: own.id }, data });
          else {
            await tx.agentProfile.create({
              data: { ...data, tenantId: actor.tenantId, role: r.role, promptVersion: before?.promptVersion ?? 'v1' },
            });
          }
          await audit(tx, actor, 'role.update', `role:${r.role}`, {
            primaryModelId: { from: before?.primaryModelId ?? null, to: primaryId },
            backupModelId: { from: before?.backupModelId ?? null, to: backupId },
            params: { from: before?.params ?? null, to: r.params },
          });
        }
      });
      store.invalidate(actor.tenantId);
      return { roles: await rolesView(actor.tenantId) };
    });

    app.post('/v1/settings/roles/test', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const ctx = settingsCtx(actor, request);
      store.invalidate(actor.tenantId);
      const results = await Promise.all(
        AgentRole.options.map(async (role) => {
          const profile = await store.resolveProfile(actor.tenantId, role);
          if (!profile) {
            return {
              role,
              ok: false,
              checks: [],
              error: { code: 'not_configured', message: 'No usable model for this job' },
            };
          }
          const targets: ResolvedModel[] = [profile.primary, ...(profile.backup ? [profile.backup] : [])];
          const checks = [];
          for (const m of targets) {
            const started = Date.now();
            try {
              const res = await gateway.checkModel(ctx, m);
              checks.push({
                modelId: m.modelId,
                provider: m.provider,
                ok: true,
                latencyMs: Date.now() - started,
                costUsd: res.costUsd,
              });
            } catch (e) {
              checks.push({
                modelId: m.modelId,
                provider: m.provider,
                ok: false,
                latencyMs: Date.now() - started,
                error: gatewayMessage(e),
              });
            }
          }
          return { role, ok: checks.every((c) => c.ok), checks };
        }),
      );
      return { ok: results.every((r) => r.ok), roles: results };
    });

    // ---- Defaults ----
    app.get('/v1/settings/defaults', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const row = await db.workspaceSettings.findUnique({ where: { tenantId: actor.tenantId } });
      const parsed = WorkspaceDefaults.safeParse(row?.defaults);
      return { defaults: parsed.success ? parsed.data : RECOMMENDED_DEFAULTS, recommended: RECOMMENDED_DEFAULTS };
    });

    app.put('/v1/settings/defaults', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const defaults = parseBody(WorkspaceDefaults, request.body);
      await db.$transaction(async (tx) => {
        const before = await tx.workspaceSettings.findUnique({ where: { tenantId: actor.tenantId } });
        await tx.workspaceSettings.upsert({
          where: { tenantId: actor.tenantId },
          create: { tenantId: actor.tenantId, defaults, budget: RECOMMENDED_BUDGET },
          update: { defaults },
        });
        await audit(tx, actor, 'defaults.update', `tenant:${actor.tenantId}`, {
          from: before?.defaults ?? null,
          to: defaults,
        });
      });
      return { defaults, recommended: RECOMMENDED_DEFAULTS };
    });

    // ---- Budget ----
    async function budgetView(tenantId: string) {
      const row = await db.workspaceSettings.findUnique({ where: { tenantId } });
      const parsed = Budget.safeParse(row?.budget);
      const month = monthKey(new Date());
      const counter = await db.spendCounter.findUnique({
        where: { tenantId_scope_scopeKey: { tenantId, scope: 'month', scopeKey: month } },
      });
      return {
        budget: parsed.success ? parsed.data : RECOMMENDED_BUDGET,
        recommended: RECOMMENDED_BUDGET,
        spend: { month, monthUsd: counter?.spentUsd.toNumber() ?? 0 },
      };
    }

    app.get('/v1/settings/budget', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      return budgetView(actor.tenantId);
    });

    app.put('/v1/settings/budget', async (request) => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const budget = parseBody(Budget, request.body);
      await db.$transaction(async (tx) => {
        const before = await tx.workspaceSettings.findUnique({ where: { tenantId: actor.tenantId } });
        await tx.workspaceSettings.upsert({
          where: { tenantId: actor.tenantId },
          create: { tenantId: actor.tenantId, defaults: RECOMMENDED_DEFAULTS, budget },
          update: { budget },
        });
        await audit(tx, actor, 'budget.update', `tenant:${actor.tenantId}`, {
          from: before?.budget ?? null,
          to: budget,
        });
      });
      store.invalidate(actor.tenantId);
      return budgetView(actor.tenantId);
    });
  };
}
