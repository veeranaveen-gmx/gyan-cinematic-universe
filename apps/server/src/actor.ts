import { DEFAULT_OWNER_ID, DEFAULT_TENANT_ID } from '@gcu/db';
import type { FastifyRequest } from 'fastify';
import { HttpProblem } from './problems.js';

export type UserRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface Actor {
  tenantId: string;
  userId: string;
  role: UserRole;
}

/**
 * Who is making the request. There is no sign-in yet (KICKOFF.md known gap), so every request is the one
 * workspace's owner; this is the single place that changes when sign-in arrives.
 */
export function actorFor(_request: FastifyRequest): Actor {
  return { tenantId: DEFAULT_TENANT_ID, userId: DEFAULT_OWNER_ID, role: 'owner' };
}

export function requireAdmin(actor: Actor): void {
  if (actor.role !== 'owner' && actor.role !== 'admin') {
    throw new HttpProblem(403, 'forbidden', 'Only workspace owners and admins can change this');
  }
}

export function requireOwner(actor: Actor): void {
  if (actor.role !== 'owner') throw new HttpProblem(403, 'forbidden', 'Only the workspace owner can change this');
}
