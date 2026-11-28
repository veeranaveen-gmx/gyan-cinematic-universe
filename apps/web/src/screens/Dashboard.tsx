import type { ProjectSummary } from '@gcu/shared';
import { useState } from 'react';
import { projectsApi } from '../api/endpoints';
import { ApiError, describeError } from '../api/problem';
import { Icon } from '../components/Icon';
import { useOverlays } from '../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { hashIndex, money, plural, relativeTime } from '../lib/format';
import { navigate, paths } from '../router';
import { useApp } from '../state/AppContext';
import { useSession } from '../state/session';
import { stageChip } from '../state/stages';
import { useResource } from '../state/useResource';

const POSTERS = ['p1', 'p2', 'p3'] as const;

function NewProjectButton() {
  return (
    <button type="button" className="btn btn-primary btn-lg" onClick={() => navigate(paths.newProject())}>
      <Icon name="plus" />
      New project
    </button>
  );
}

function posterCaption(p: ProjectSummary): string | null {
  if (p.shotCount) {
    const scenes = p.sceneCount ? `${plural(p.sceneCount, 'scene')} · ` : '';
    const planned = p.stage === 'LOCKED' || p.stage === 'RENDERING' || p.stage === 'COMPLETED' ? '' : ' planned';
    return `${scenes}${plural(p.shotCount, 'shot')}${planned}`;
  }
  if (p.storyVersion) return `Draft v${p.storyVersion}`;
  return null;
}

export function ProjectCard({
  project: p,
  onDelete,
  showOwner = false,
}: {
  project: ProjectSummary;
  /** Omitted for read-only accounts: no delete control. */
  onDelete?: (p: ProjectSummary) => void;
  /** The admin's dashboard lists everyone's projects; say whose each one is. */
  showOwner?: boolean;
}) {
  const chip = stageChip(p.stage, p.entryPath, p.activity);
  const caption = posterCaption(p);
  const title = p.title || 'Untitled project';
  return (
    // The delete control sits beside the card's button, not inside it: a button may not contain another button.
    <div className="proj-wrap">
      <button type="button" className="card proj" onClick={() => navigate(paths.project(p.id))}>
        <div className={`poster ${POSTERS[hashIndex(p.id, POSTERS.length)]}`}>
          <span className={`chip ${chip.tone} tag`}>{chip.label}</span>
          {caption && <span className="scenes">{caption}</span>}
        </div>
        <div className="proj-body">
          <h3>{title}</h3>
          {p.logline && (
            <p className="muted" style={{ fontSize: 13 }}>
              {p.logline}
            </p>
          )}
          {showOwner && (
            <span className="proj-owner">
              <Icon name="user" size={12} />
              {p.owner.name}
            </span>
          )}
          <div className="meta">
            <span>Updated {relativeTime(p.updatedAt)}</span>
            <span>
              {money(p.costUsd)} {p.stage === 'COMPLETED' ? 'total' : 'so far'}
            </span>
          </div>
        </div>
      </button>
      {onDelete && (
        <button
          type="button"
          className="icon-btn proj-delete"
          aria-label={`Delete ${title}`}
          title="Delete project"
          onClick={() => onDelete(p)}
        >
          <Icon name="trash" size={16} />
        </button>
      )}
    </div>
  );
}

export function Dashboard() {
  const list = useResource((signal) => projectsApi.list({ signal }), []);
  const { budget, queue } = useApp();
  const { user } = useSession();
  const isAdmin = user?.isAdmin ?? false;
  const canWrite = user?.status === 'active';
  const { confirm, toast } = useOverlays();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const remove = async (p: ProjectSummary) => {
    const title = p.title || 'Untitled project';
    const ok = await confirm({
      title: `Delete “${title}”?`,
      text: 'Its story, brief, shot plan and PDFs leave your workspace. Work in progress stops. This can’t be undone here.',
      ok: 'Delete project',
      icon: 'trash',
    });
    if (!ok) return;
    // Hidden at once; shown again if the delete fails.
    setHidden((h) => new Set(h).add(p.id));
    try {
      await queue.enqueue({
        label: `deleting “${title}”`,
        run: ({ idempotencyKey, signal }) => projectsApi.remove(p.id, { idempotencyKey, signal }),
      });
      toast(`Deleted “${title}”`);
      list.reload();
    } catch (e) {
      setHidden((h) => {
        const next = new Set(h);
        next.delete(p.id);
        return next;
      });
      // Already gone (e.g. deleted in another tab) is the outcome the creator wanted.
      if (e instanceof ApiError && e.status === 404) list.reload();
      else toast(`Couldn’t delete “${title}”: ${describeError(e)}`);
    }
  };

  const head = (
    <div className="page-head">
      <div>
        <h1>{isAdmin ? 'All projects' : 'Your projects'}</h1>
        <p>
          {isAdmin
            ? 'Every project in the workspace, yours and your team’s.'
            : 'Turn any story into a shot-by-shot plan that every later stage can follow.'}
        </p>
      </div>
      {canWrite && <NewProjectButton />}
    </div>
  );

  if (list.error && !list.data) {
    return (
      <section>
        {head}
        <ErrorState error={list.error} onRetry={list.reload} title="We couldn’t load your projects" />
      </section>
    );
  }
  if (!list.data) {
    return (
      <section>
        {head}
        <LoadingState label="Loading your projects…" />
      </section>
    );
  }

  const projects = list.data.projects.filter((p) => !hidden.has(p.id));
  const { totals } = list.data;
  const b = budget.data;
  const left = b ? Math.max(0, b.budget.monthlyUsd - b.spend.monthUsd) : null;

  return (
    <section>
      {head}
      <div className="stat-row">
        <div className="card stat">
          <small>Projects</small>
          <b>{totals.projects}</b>
          <span>
            {totals.locked} locked · {totals.inProgress} in progress
          </span>
        </div>
        <div className="card stat">
          <small>Shots planned</small>
          <b>{totals.shotsPlanned}</b>
          <span>across all projects</span>
        </div>
        <div className="card stat">
          <small>Avg. cost per shot</small>
          <b>{totals.avgCostPerShot == null ? '—' : money(totals.avgCostPerShot, 3)}</b>
          <span>all steps included</span>
        </div>
        <div className="card stat">
          <small>Team budget left</small>
          <b>{left == null ? '—' : money(left)}</b>
          <span>
            {b ? `of ${money(b.budget.monthlyUsd)}` : budget.error || !isAdmin ? 'owners and admins only' : 'loading…'}
          </span>
        </div>
      </div>
      {projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          actions={
            canWrite && (
              <button type="button" className="btn btn-primary" onClick={() => navigate(paths.newProject())}>
                <Icon name="plus" />
                Start a new story
              </button>
            )
          }
        >
          Bring a one-line idea or a finished story. We’ll shape it with you and turn it into a shot plan.
        </EmptyState>
      ) : (
        <div className="proj-grid">
          {projects.map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              onDelete={canWrite ? (x) => void remove(x) : undefined}
              showOwner={isAdmin && p.owner.id !== user?.id}
            />
          ))}
          {canWrite && (
            <button type="button" className="proj-new" onClick={() => navigate(paths.newProject())}>
              <span className="plus">
                <Icon name="plus" />
              </span>
              Start a new story
            </button>
          )}
        </div>
      )}
    </section>
  );
}
