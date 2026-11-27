/**
 * There is no sign-in yet (KICKOFF.md section 0, known gap): every request belongs to this one workspace and
 * its owner. All data still carries tenant_id, so adding sign-in only changes how the server resolves these IDs.
 */
export const DEFAULT_TENANT_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_OWNER_ID = '00000000-0000-4000-8000-000000000002';

/** Adds the tenant filter to a Prisma `where` clause, so no query can forget it. */
export function inTenant<W extends object>(tenantId: string, where?: W): W & { tenantId: string } {
  return { ...(where ?? ({} as W)), tenantId };
}
