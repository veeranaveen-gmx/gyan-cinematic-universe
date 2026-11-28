import type { AdminUserView } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import { parseRoute } from '../../router';
import { actionsFor } from './UsersScreen';

const base: AdminUserView = {
  id: 'u1',
  name: 'Mira',
  email: 'mira@example.com',
  role: 'editor',
  status: 'pending',
  createdAt: '2026-11-28T10:00:00.000Z',
  lastLoginAt: null,
  projectCount: 0,
  isSelf: false,
};

describe('Manage users', () => {
  it('offers the next step for each status, and nothing for yourself or the owner', () => {
    const labels = (u: Partial<AdminUserView>) => actionsFor({ ...base, ...u }).map((a) => a.label);
    expect(labels({ status: 'pending' })).toEqual(['Approve', 'Block']);
    expect(labels({ status: 'active' })).toEqual(['Make read-only', 'Block']);
    expect(labels({ status: 'restricted' })).toEqual(['Allow editing', 'Block']);
    expect(labels({ status: 'blocked' })).toEqual(['Unblock']);
    expect(labels({ status: 'active', isSelf: true })).toEqual([]);
    expect(labels({ status: 'active', role: 'owner' })).toEqual([]);
  });

  it('routes /users, and sends a signed-in visitor of /login home', () => {
    expect(parseRoute('/users')).toEqual({ name: 'users' });
    expect(parseRoute('/login')).toEqual({ name: 'dashboard' });
    expect(parseRoute('/signup')).toEqual({ name: 'dashboard' });
  });
});
