import type { UserStatus } from '@gcu/shared';
import type { FastifyRequest } from 'fastify';
import { HttpProblem } from './problems.js';

export type UserRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface Actor {
  tenantId: string;
  userId: string;
  role: UserRole;
  status: UserStatus;
  /** Owners and admins: workspace settings, Manage users, and every user's projects. */
  isAdmin: boolean;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook (auth/hook.ts) from the session cookie; absent when nobody is signed in. */
    actor?: Actor;
  }
}

export function isAdminRole(role: UserRole): boolean {
  return role === 'owner' || role === 'admin';
}

/** Who is making the request. The auth hook has already refused unauthenticated requests to protected routes. */
export function actorFor(request: FastifyRequest): Actor {
  if (!request.actor) throw new HttpProblem(401, 'unauthenticated', 'Sign in to continue');
  return request.actor;
}

/** The projects an actor may see: their own, or every project in the workspace for owners and admins. */
export function projectScope(actor: Actor): { tenantId: string; ownerId?: string } {
  return actor.isAdmin ? { tenantId: actor.tenantId } : { tenantId: actor.tenantId, ownerId: actor.userId };
}

export function requireAdmin(actor: Actor): void {
  if (!actor.isAdmin) {
    throw new HttpProblem(403, 'forbidden', 'Only workspace owners and admins can change this');
  }
}

export function requireOwner(actor: Actor): void {
  if (actor.role !== 'owner') throw new HttpProblem(403, 'forbidden', 'Only the workspace owner can change this');
}
