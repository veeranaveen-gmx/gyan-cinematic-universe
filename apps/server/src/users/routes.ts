import type { Prisma } from '@gcu/db';
import { type Db } from '@gcu/db';
import {
  ADMIN_USERS_PAGE,
  AdminUserPatch,
  AdminUserQuery,
  UserStatus,
  type AdminUserListResponse,
  type AdminUserView,
} from '@gcu/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor, requireAdmin, type Actor } from '../actor.js';
import { HttpProblem, parseBody } from '../problems.js';

const IdParam = z.object({ id: z.string().uuid() });

/** Opaque to the browser: the last row's createdAt and id, so pages stay stable while users sign up. */
function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const createdAt = new Date(at ?? '');
  if (!id || Number.isNaN(createdAt.getTime()) || !z.string().uuid().safeParse(id).success) {
    throw new HttpProblem(400, 'invalid_cursor', 'This page link is not valid; start from the first page');
  }
  return { createdAt, id };
}

const USER_SELECT = {
  id: true,
  displayName: true,
  email: true,
  role: true,
  status: true,
  createdAt: true,
  lastLoginAt: true,
} as const;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

function view(actor: Actor, row: UserRow, projectCount: number): AdminUserView {
  return {
    id: row.id,
    name: row.displayName,
    email: row.email,
    role: row.role,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    projectCount,
    isSelf: row.id === actor.userId,
  };
}

async function projectCounts(db: Db, tenantId: string, userIds: string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) return new Map();
  const rows = await db.project.groupBy({
    by: ['ownerId'],
    where: { tenantId, ownerId: { in: userIds }, deletedAt: null },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.ownerId, r._count._all]));
}

/** Manage users (owners and admins): approve sign-ups, restrict to read-only, block, and change roles. */
export function userRoutes(db: Db) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/v1/admin/users', async (request): Promise<AdminUserListResponse> => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const query = parseBody(AdminUserQuery, request.query);
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      const and: Prisma.UserWhereInput[] = [{ tenantId: actor.tenantId }];
      if (query.status) and.push({ status: query.status });
      if (query.q) {
        and.push({
          OR: [
            { email: { contains: query.q, mode: 'insensitive' } },
            { displayName: { contains: query.q, mode: 'insensitive' } },
          ],
        });
      }
      if (after) {
        and.push({
          OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }],
        });
      }
      const [rows, grouped] = await Promise.all([
        db.user.findMany({
          where: { AND: and },
          select: USER_SELECT,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: ADMIN_USERS_PAGE + 1,
        }),
        db.user.groupBy({ by: ['status'], where: { tenantId: actor.tenantId }, _count: { _all: true } }),
      ]);
      const page = rows.slice(0, ADMIN_USERS_PAGE);
      const counts = await projectCounts(
        db,
        actor.tenantId,
        page.map((r) => r.id),
      );
      const byStatus = Object.fromEntries(UserStatus.options.map((s) => [s, 0])) as AdminUserListResponse['counts'];
      for (const g of grouped) byStatus[g.status] = g._count._all;
      return {
        users: page.map((r) => view(actor, r, counts.get(r.id) ?? 0)),
        counts: byStatus,
        nextCursor: rows.length > ADMIN_USERS_PAGE ? encodeCursor(page[page.length - 1]!) : null,
      };
    });

    app.patch('/v1/admin/users/:id', async (request): Promise<AdminUserView> => {
      const actor = actorFor(request);
      requireAdmin(actor);
      const { id } = parseBody(IdParam, request.params);
      const patch = parseBody(AdminUserPatch, request.body);
      if (id === actor.userId) {
        throw new HttpProblem(409, 'cannot_change_self', 'You cannot change your own access', 'Ask another admin.');
      }
      if (patch.role === 'admin' && actor.role !== 'owner') {
        throw new HttpProblem(403, 'forbidden', 'Only the workspace owner can make someone an admin');
      }
      const row = await db.$transaction(async (tx) => {
        // Row lock: two admins changing one user at once apply one after the other, each audited against the truth.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM users WHERE id = ${id}::uuid AND tenant_id = ${actor.tenantId}::uuid FOR UPDATE`;
        if (locked.length === 0) throw new HttpProblem(404, 'not_found', 'User not found');
        const before = await tx.user.findUniqueOrThrow({ where: { id }, select: USER_SELECT });
        if (before.role === 'owner') {
          throw new HttpProblem(403, 'forbidden', 'The workspace owner’s access cannot be changed');
        }
        if (before.role === 'admin' && actor.role !== 'owner') {
          throw new HttpProblem(403, 'forbidden', 'Only the workspace owner can change another admin');
        }
        const after = await tx.user.update({
          where: { id },
          data: {
            ...(patch.status ? { status: patch.status } : {}),
            ...(patch.role ? { role: patch.role } : {}),
            // Unblocking also clears a sign-in lockout, so the person can sign in straight away.
            ...(patch.status && patch.status !== 'blocked' ? { failedLogins: 0, lockedUntil: null } : {}),
          },
          select: USER_SELECT,
        });
        if (patch.status === 'blocked') {
          // Blocking signs the person out everywhere, at once.
          await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
        }
        const diff: Record<string, { from: string; to: string }> = {};
        if (patch.status && patch.status !== before.status) diff.status = { from: before.status, to: patch.status };
        if (patch.role && patch.role !== before.role) diff.role = { from: before.role, to: patch.role };
        const action =
          before.status === 'pending' && patch.status === 'active'
            ? 'user.approve'
            : patch.status === 'blocked'
              ? 'user.block'
              : patch.status === 'restricted'
                ? 'user.restrict'
                : patch.status === 'active'
                  ? 'user.activate'
                  : 'user.role';
        await tx.auditLog.create({
          data: { tenantId: actor.tenantId, actorId: actor.userId, action, target: `user:${id}`, diff },
        });
        return after;
      });
      const counts = await projectCounts(db, actor.tenantId, [row.id]);
      return view(actor, row, counts.get(row.id) ?? 0);
    });
  };
}
