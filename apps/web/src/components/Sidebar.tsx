import { initials, money, moneyShort } from '../lib/format';
import { navigate, paths, type Route } from '../router';
import { useApp } from '../state/AppContext';
import { useSession } from '../state/session';
import { useTheme } from '../state/theme';
import { Icon } from './Icon';

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', editor: 'Editor', viewer: 'Viewer' } as const;

export function Sidebar({ route, open, onClose }: { route: Route; open: boolean; onClose: () => void }) {
  const { me, budget, openProject, queue } = useApp();
  const session = useSession();
  const isAdmin = session.user?.isAdmin ?? false;
  const { theme, toggle } = useTheme();
  const go = (path: string) => {
    onClose();
    navigate(path);
  };

  const b = budget.data;
  const spent = b?.spend.monthUsd ?? null;
  const limit = b?.budget.monthlyUsd ?? null;
  const share = spent != null && limit ? Math.min(100, (spent / limit) * 100) : 0;
  const budgetText = spent != null && limit != null ? `${money(spent)} / ${moneyShort(limit)}` : '—';
  const user = me.data;

  return (
    <aside className={`sidebar${open ? ' open' : ''}`} id="sidebar" aria-label="Main navigation">
      <div className="brand">
        <div className="brand-mark">
          <Icon name="film" size={18} />
        </div>
        <div>
          <b>GMX Cinematic Universe</b>
          <span>Story &amp; shot planner</span>
        </div>
      </div>
      <button
        type="button"
        className={`nav-item${route.name === 'dashboard' ? ' active' : ''}`}
        aria-current={route.name === 'dashboard' ? 'page' : undefined}
        onClick={() => go(paths.dashboard())}
      >
        <Icon name="folder" />
        Projects
      </button>
      {isAdmin && (
        <button
          type="button"
          className={`nav-item${route.name === 'users' ? ' active' : ''}`}
          aria-current={route.name === 'users' ? 'page' : undefined}
          onClick={() => go(paths.users())}
        >
          <Icon name="users" />
          Manage users
        </button>
      )}
      <div className="side-foot">
        <div className="stack gap-4">
          <button type="button" className="nav-item" aria-label="Switch colour theme" onClick={toggle}>
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
          </button>
          <button
            type="button"
            className={`nav-item${route.name === 'settings' ? ' active' : ''}`}
            aria-current={route.name === 'settings' ? 'page' : undefined}
            onClick={() => go(paths.settings())}
          >
            <Icon name="gear" />
            Settings
          </button>
          {isAdmin && (
            <button
              type="button"
              className="budget"
              aria-label={
                spent != null && limit != null
                  ? `Team budget: ${money(spent)} of ${moneyShort(limit)} used. Open budget settings`
                  : 'Team budget. Open budget settings'
              }
              onClick={() => go(paths.settings('budget'))}
            >
              <div className="row">
                <span>Team budget</span>
                <b style={{ color: 'var(--ink)' }}>{budgetText}</b>
              </div>
              <div className="meter">
                <i style={{ width: `${share}%` }} />
              </div>
              {openProject && (
                <div className="row">
                  <span>This project</span>
                  <span>{money(openProject.costUsd ?? 0, 3)}</span>
                </div>
              )}
            </button>
          )}
        </div>
        <button type="button" className="user" aria-label="Your profile" onClick={() => go(paths.settings('profile'))}>
          <div className="avatar" style={user ? { background: user.avatarColor } : undefined}>
            {user ? initials(user.displayName) : ''}
          </div>
          <div>
            <b>{user?.displayName ?? (me.error ? 'Profile unavailable' : 'Loading…')}</b>
            <span>
              {user
                ? `${ROLE_LABEL[user.role] ?? user.role}${session.user?.status === 'restricted' ? ' · read-only' : ''} · ${user.workspace.name}`
                : ''}
            </span>
          </div>
        </button>
        <button
          type="button"
          className="nav-item"
          onClick={() => {
            if (queue.hasPending() && !window.confirm('Some changes are still saving. Sign out anyway?')) return;
            onClose();
            void session.signOut();
          }}
        >
          <Icon name="logout" />
          Sign out
        </button>
      </div>
    </aside>
  );
}
