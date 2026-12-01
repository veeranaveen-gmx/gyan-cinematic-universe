import type { ProjectStage } from '@gcu/shared';
import { clockTime } from '../lib/format';
import { navigate, paths } from '../router';
import { useApp, useSaveStatus } from '../state/AppContext';
import { useSession } from '../state/session';
import { stepViews } from '../state/stages';
import { Icon } from './Icon';
import { useTrackProgressLoader } from './NextStep';

export function Topbar({ crumbTitle, onMenu }: { crumbTitle: string; onMenu: () => void }) {
  const { openProject, trackDone } = useApp();
  useTrackProgressLoader();
  const { tracks } = useSession();
  const steps = openProject
    ? stepViews(
        openProject.stage
          ? { stage: openProject.stage as ProjectStage, approvedStoryVersion: openProject.approvedStoryVersion }
          : null,
        openProject.screen,
        tracks,
        openProject.id ? trackDone[openProject.id] : undefined,
      )
    : [];
  return (
    <header className="topbar">
      <button type="button" className="icon-btn menu-btn" aria-label="Open menu" onClick={onMenu}>
        <Icon name="menu" />
      </button>
      <div className="crumb">
        <button type="button" className="crumb-link" onClick={() => navigate(paths.dashboard())}>
          {openProject ? 'All projects' : 'Workspace'}
        </button>
        <b>{openProject ? openProject.title : crumbTitle}</b>
      </div>
      {openProject && (
        <nav aria-label="Project progress">
          <ol className="stepper">
            {steps.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className={`step ${s.status}${s.complete && s.status === 'current' ? ' done' : ''}`}
                  aria-current={s.status === 'current' ? 'step' : undefined}
                  disabled={s.disabled}
                  title={s.reason ?? undefined}
                  onClick={() =>
                    openProject.id && s.status !== 'current' && navigate(paths.project(openProject.id, s.id))
                  }
                >
                  <span className="num">{s.complete ? <Icon name="check" size={13} /> : s.index + 1}</span>
                  <span className="lbl">{s.label}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
      )}
      <div className="top-right">
        {openProject && <AutosavePill />}
        {openProject && (
          <button
            type="button"
            className="btn btn-sm btn-exit"
            aria-label="Exit project and go to all projects"
            title="Exit to all projects"
            onClick={() => navigate(paths.dashboard())}
          >
            <Icon name="logout" size={15} />
            <span className="exit-lbl">Exit</span>
          </button>
        )}
      </div>
    </header>
  );
}

/** Auto-save on → Saving… → back, or an error state with Retry; the change stays queued until it is written. */
export function AutosavePill() {
  const { queue } = useApp();
  const s = useSaveStatus();
  const last = s.lastSavedAt ? ` Last saved at ${clockTime(s.lastSavedAt)}.` : '';

  if (s.state === 'error') {
    const what = s.label ? `Couldn’t save ${s.label}.` : 'Couldn’t save your change.';
    return (
      <span
        className="autosave error"
        role="status"
        aria-live="assertive"
        title={`${what} It is kept here until it saves.${last}`}
      >
        <Icon name="alert" size={15} />
        <span id="autosave-text">Not saved ·</span>
        <button type="button" className="as-retry" onClick={() => queue.retry()}>
          Retry
        </button>
      </span>
    );
  }
  if (s.state === 'saving') {
    return (
      <span className="autosave saving" role="status" aria-live="polite" title={`Saving your changes.${last}`}>
        <Icon name="history" size={15} />
        <span id="autosave-text">Saving…</span>
      </span>
    );
  }
  return (
    <span
      className="autosave"
      role="status"
      aria-live="polite"
      title={
        s.lastSavedAt
          ? `Auto-save is on.${last}`
          : 'Every change is saved as you go. You can leave anytime and pick up where you left off.'
      }
    >
      <Icon name="cloud-check" size={15} />
      <span id="autosave-text">Auto-save on</span>
    </span>
  );
}
