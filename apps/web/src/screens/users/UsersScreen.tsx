import type { AdminUserListResponse, AdminUserPatch, AdminUserView, UserStatus } from '@gcu/shared';
import { useEffect, useState } from 'react';
import { usersApi } from '../../api/endpoints';
import { describeError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { initials, plural, relativeTime } from '../../lib/format';
import { useApp } from '../../state/AppContext';
import { useSession } from '../../state/session';

type Filter = UserStatus | 'all';

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Waiting' },
  { id: 'active', label: 'Active' },
  { id: 'restricted', label: 'Read-only' },
  { id: 'blocked', label: 'Blocked' },
];

export const STATUS_CHIP: Record<UserStatus, { label: string; tone: string }> = {
  pending: { label: 'Waiting for approval', tone: 'warn' },
  active: { label: 'Active', tone: 'ok' },
  restricted: { label: 'Read-only', tone: 'info' },
  blocked: { label: 'Blocked', tone: 'bad' },
};

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', editor: 'Member', viewer: 'Viewer' } as const;

interface Action {
  label: string;
  patch: AdminUserPatch;
  primary?: boolean;
  danger?: boolean;
}

/** What the admin can do next with an account, by its status. */
export function actionsFor(u: AdminUserView): Action[] {
  if (u.isSelf || u.role === 'owner') return [];
  const block: Action = { label: 'Block', patch: { status: 'blocked' }, danger: true };
  switch (u.status) {
    case 'pending':
      return [{ label: 'Approve', patch: { status: 'active' }, primary: true }, block];
    case 'active':
      return [{ label: 'Make read-only', patch: { status: 'restricted' } }, block];
    case 'restricted':
      return [{ label: 'Allow editing', patch: { status: 'active' }, primary: true }, block];
    case 'blocked':
      return [{ label: 'Unblock', patch: { status: 'active' }, primary: true }];
  }
}

/** Manage users (owners and admins): approve sign-ups, make accounts read-only, block them, and set roles. */
export function UsersScreen() {
  const { user: me } = useSession();
  const { queue } = useApp();
  const { confirm, toast } = useOverlays();
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<AdminUserListResponse | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [version, setVersion] = useState(0);

  // Typing settles for a moment before the search runs, so each keystroke is not a request.
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    const c = new AbortController();
    setError(undefined);
    usersApi
      .list({ status: filter === 'all' ? undefined : filter, q: query || undefined }, { signal: c.signal })
      .then(setData, (e: unknown) => !c.signal.aborted && setError(e));
    return () => c.abort();
  }, [filter, query, version]);

  if (!me?.isAdmin) {
    return (
      <EmptyState icon="lock" title="Owners and admins only">
        Ask a workspace owner or admin to manage users.
      </EmptyState>
    );
  }

  const loadMore = async () => {
    if (!data?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await usersApi.list({
        status: filter === 'all' ? undefined : filter,
        q: query || undefined,
        cursor: data.nextCursor,
      });
      setData((d) => (d ? { ...next, users: [...d.users, ...next.users] } : next));
    } catch (e) {
      toast(`Couldn’t load more users: ${describeError(e)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const apply = async (u: AdminUserView, action: Action) => {
    if (action.patch.status === 'blocked') {
      const ok = await confirm({
        title: `Block ${u.name}?`,
        text: `${u.email} is signed out everywhere at once and can’t sign in again until you unblock them. Their projects stay in the workspace.`,
        ok: 'Block',
        icon: 'lock',
      });
      if (!ok) return;
    }
    setBusy((b) => new Set(b).add(u.id));
    try {
      const updated = await queue.enqueue({
        label: `updating ${u.name}`,
        run: ({ idempotencyKey, signal }) => usersApi.update(u.id, action.patch, { idempotencyKey, signal }),
      });
      setData((d) => d && { ...d, users: d.users.map((x) => (x.id === u.id ? updated : x)) });
      toast(
        `${u.name}: ${STATUS_CHIP[updated.status].label.toLowerCase()}${action.patch.role ? `, ${ROLE_LABEL[updated.role].toLowerCase()}` : ''}`,
      );
      // The counts on the filter tabs changed; refresh them (and drop the row if it left the filter).
      setVersion((v) => v + 1);
    } catch (e) {
      toast(`Couldn’t update ${u.name}: ${describeError(e)}`);
    } finally {
      setBusy((b) => {
        const next = new Set(b);
        next.delete(u.id);
        return next;
      });
    }
  };

  const counts = data?.counts;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : null;

  return (
    <section id="screen-users">
      <div className="page-head">
        <div>
          <h1>Manage users</h1>
          <p>
            Approve new sign-ups, make an account read-only, or block it. Blocking signs the person out at once; their
            projects stay in the workspace.
          </p>
        </div>
        {counts && counts.pending > 0 && (
          <span className="chip warn">
            <Icon name="clock" size={12} />
            {plural(counts.pending, 'account')} waiting for approval
          </span>
        )}
      </div>

      <div className="users-toolbar">
        <div className="seg" role="group" aria-label="Show users">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
              {counts && <span className="seg-count">{f.id === 'all' ? total : counts[f.id]}</span>}
            </button>
          ))}
        </div>
        <input
          className="input users-search"
          type="search"
          placeholder="Search by name or email"
          aria-label="Search users by name or email"
          value={search}
          maxLength={120}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {error !== undefined && !data ? (
        <ErrorState error={error} onRetry={() => setVersion((v) => v + 1)} title="We couldn’t load the users" />
      ) : !data ? (
        <LoadingState label="Loading users…" />
      ) : data.users.length === 0 ? (
        <EmptyState icon="users" title={query ? 'No users match' : 'No users here'}>
          {query ? 'Try another name or email.' : 'Nobody has this status right now.'}
        </EmptyState>
      ) : (
        <div className="card table-wrap mt-16">
          <table className="set-table users-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Status</th>
                <th>Projects</th>
                <th>Last sign-in</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div className="user-cell">
                      <div className="avatar sm" aria-hidden="true">
                        {initials(u.name)}
                      </div>
                      <div>
                        <b>
                          {u.name}
                          {u.isSelf && <span className="muted"> (you)</span>}
                        </b>
                        <span className="muted">{u.email}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    {me.role === 'owner' && !u.isSelf && u.role !== 'owner' && u.status !== 'pending' ? (
                      <select
                        className="select"
                        aria-label={`Role of ${u.name}`}
                        value={u.role === 'admin' ? 'admin' : 'editor'}
                        disabled={busy.has(u.id)}
                        onChange={(e) =>
                          void apply(u, { label: 'role', patch: { role: e.target.value as 'admin' | 'editor' } })
                        }
                      >
                        <option value="editor">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                    ) : (
                      ROLE_LABEL[u.role]
                    )}
                  </td>
                  <td>
                    <span className={`chip ${STATUS_CHIP[u.status].tone}`}>{STATUS_CHIP[u.status].label}</span>
                  </td>
                  <td>{u.projectCount}</td>
                  <td className="muted">{u.lastLoginAt ? relativeTime(u.lastLoginAt) : 'Never'}</td>
                  <td>
                    <div className="row gap-8 users-actions">
                      {actionsFor(u).map((a) => (
                        <button
                          key={a.label}
                          type="button"
                          className={`btn btn-sm${a.primary ? ' btn-primary' : ''}${a.danger ? ' btn-bad' : ''}`}
                          disabled={busy.has(u.id)}
                          onClick={() => void apply(u, a)}
                        >
                          {a.label}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data?.nextCursor && (
        <div className="row mt-16" style={{ justifyContent: 'center' }}>
          <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? 'Loading…' : 'Show more'}
          </button>
        </div>
      )}
    </section>
  );
}
