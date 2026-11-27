import { useRef, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../../components/Icon';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { navigate, paths, SETTINGS_TABS, type SettingsTab } from '../../router';
import { useApp } from '../../state/AppContext';
import { BudgetTab } from './BudgetTab';
import { DefaultsTab } from './DefaultsTab';
import { ProfileTab } from './ProfileTab';
import { ProvidersTab } from './ProvidersTab';
import { RolesTab } from './RolesTab';

const TABS: Record<SettingsTab, { label: string; icon: IconName; admin: boolean }> = {
  profile: { label: 'Profile', icon: 'user', admin: false },
  providers: { label: 'Providers', icon: 'plug', admin: true },
  roles: { label: 'Model for each job', icon: 'sparkle', admin: true },
  defaults: { label: 'Defaults', icon: 'sliders', admin: true },
  budget: { label: 'Budget', icon: 'coins', admin: true },
};

export function SettingsScreen({ tab }: { tab: SettingsTab }) {
  const { me } = useApp();
  const refs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const isAdmin = me.data ? me.data.role === 'owner' || me.data.role === 'admin' : true;

  // Arrow keys move between tabs, as the WAI-ARIA tabs pattern expects.
  const onKeyDown = (e: KeyboardEvent) => {
    const i = SETTINGS_TABS.indexOf(tab);
    const next =
      e.key === 'ArrowRight'
        ? SETTINGS_TABS[(i + 1) % SETTINGS_TABS.length]
        : e.key === 'ArrowLeft'
          ? SETTINGS_TABS[(i - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length]
          : e.key === 'Home'
            ? SETTINGS_TABS[0]
            : e.key === 'End'
              ? SETTINGS_TABS[SETTINGS_TABS.length - 1]
              : undefined;
    if (!next) return;
    e.preventDefault();
    navigate(paths.settings(next), { replace: true });
    refs.current[next]?.focus();
  };

  let panel;
  if (TABS[tab].admin && !isAdmin) {
    panel = (
      <EmptyState icon="lock" title="Owners and admins only">
        Ask a workspace owner or admin to change providers, models, defaults or the budget.
      </EmptyState>
    );
  } else if (tab === 'profile') {
    panel = me.data ? (
      <ProfileTab me={me.data} onSaved={me.set} />
    ) : me.error ? (
      <ErrorState error={me.error} onRetry={me.reload} />
    ) : (
      <LoadingState label="Loading your profile…" />
    );
  } else if (tab === 'providers') panel = <ProvidersTab />;
  else if (tab === 'roles') panel = <RolesTab />;
  else if (tab === 'defaults') panel = <DefaultsTab />;
  else panel = <BudgetTab />;

  return (
    <section id="screen-settings">
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p>
            Your profile, the AI providers and models the product runs on, and workspace defaults. Model changes apply
            to new projects; running projects keep the models they started with.
          </p>
        </div>
        <span className="chip">
          <Icon name="lock" size={12} />
          Locked tabs: owners and admins only
        </span>
      </div>
      <div className="tabs" role="tablist" aria-label="Settings" onKeyDown={onKeyDown}>
        {SETTINGS_TABS.map((t) => (
          <button
            key={t}
            ref={(el) => {
              refs.current[t] = el;
            }}
            type="button"
            className="tab"
            role="tab"
            id={`stab-tab-${t}`}
            aria-selected={t === tab}
            aria-controls={`stab-${t}`}
            tabIndex={t === tab ? 0 : -1}
            onClick={() => navigate(paths.settings(t))}
          >
            <Icon name={TABS[t].icon} size={16} />
            {TABS[t].label}
            {TABS[t].admin && (
              <span className="tab-lock" aria-label="Admins only">
                <Icon name="lock" size={12} />
              </span>
            )}
          </button>
        ))}
      </div>
      <div id={`stab-${tab}`} role="tabpanel" aria-labelledby={`stab-tab-${tab}`}>
        {panel}
      </div>
    </section>
  );
}
