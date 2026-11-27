import type { ProjectSummary } from '@gcu/shared';
import { projectsApi } from '../api/endpoints';
import { Icon } from '../components/Icon';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { hashIndex, money, plural, relativeTime } from '../lib/format';
import { navigate, paths } from '../router';
import { useApp } from '../state/AppContext';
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

function ProjectCard({ project: p }: { project: ProjectSummary }) {
  const chip = stageChip(p.stage, p.entryPath, p.activity);
  const caption = posterCaption(p);
  return (
    <button type="button" className="card proj" onClick={() => navigate(paths.project(p.id))}>
      <div className={`poster ${POSTERS[hashIndex(p.id, POSTERS.length)]}`}>
        <span className={`chip ${chip.tone} tag`}>{chip.label}</span>
        {caption && <span className="scenes">{caption}</span>}
      </div>
      <div className="proj-body">
        <h3>{p.title || 'Untitled project'}</h3>
        {p.logline && (
          <p className="muted" style={{ fontSize: 13 }}>
            {p.logline}
          </p>
        )}
        <div className="meta">
          <span>Updated {relativeTime(p.updatedAt)}</span>
          <span>
            {money(p.costUsd)} {p.stage === 'COMPLETED' ? 'total' : 'so far'}
          </span>
        </div>
      </div>
    </button>
  );
}

export function Dashboard() {
  const list = useResource((signal) => projectsApi.list({ signal }), []);
  const { budget } = useApp();

  const head = (
    <div className="page-head">
      <div>
        <h1>Your projects</h1>
        <p>Turn any story into a shot-by-shot plan that every later stage can follow.</p>
      </div>
      <NewProjectButton />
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

  const { projects, totals } = list.data;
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
          <span>{b ? `of ${money(b.budget.monthlyUsd)}` : budget.error ? 'owners and admins only' : 'loading…'}</span>
        </div>
      </div>
      {projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          actions={
            <button type="button" className="btn btn-primary" onClick={() => navigate(paths.newProject())}>
              <Icon name="plus" />
              Start a new story
            </button>
          }
        >
          Bring a one-line idea or a finished story. We’ll shape it with you and turn it into a shot plan.
        </EmptyState>
      ) : (
        <div className="proj-grid">
          {projects.map((p) => (
            <ProjectCard key={p.id} project={p} />
          ))}
          <button type="button" className="proj-new" onClick={() => navigate(paths.newProject())}>
            <span className="plus">
              <Icon name="plus" />
            </span>
            Start a new story
          </button>
        </div>
      )}
    </section>
  );
}
