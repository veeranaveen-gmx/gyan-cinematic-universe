import type { ProjectView } from '@gcu/shared';
import { useEffect } from 'react';
import { projectsApi } from '../api/endpoints';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { navigate, paths } from '../router';
import { useApp } from '../state/AppContext';
import { homeStep, STEPS, type StepId } from '../state/stages';
import { useResource } from '../state/useResource';

/** Puts the open project into the header and sidebar while a project screen is mounted. */
export function useProjectHeader(project: ProjectView | undefined, screen: StepId, fallbackTitle = 'Project'): void {
  const { setOpenProject } = useApp();
  const id = project?.id ?? null;
  const title = project?.title || fallbackTitle;
  const cost = project?.costUsd ?? null;
  const stage = project?.stage ?? null;
  const approved = project?.approvedStoryVersion ?? null;
  useEffect(() => {
    setOpenProject({ id, title, costUsd: cost, stage, approvedStoryVersion: approved, screen });
  }, [id, title, cost, stage, approved, screen, setOpenProject]);
}

function BackHome() {
  return (
    <button type="button" className="btn" onClick={() => navigate(paths.dashboard())}>
      All projects
    </button>
  );
}

/** /projects/:id opens the furthest step the project has reached. */
export function ProjectRedirect({ projectId }: { projectId: string }) {
  const project = useResource((signal) => projectsApi.get(projectId, { signal }), [projectId]);
  useEffect(() => {
    const p = project.data;
    if (p) navigate(paths.project(p.id, homeStep(p.stage, p.approvedStoryVersion)), { replace: true });
  }, [project.data]);
  if (project.error) return <ErrorState error={project.error} onRetry={project.reload} actions={<BackHome />} />;
  return <LoadingState label="Opening your project…" />;
}

/** Intent, Shot plan and Export arrive in later releases; their routes say so instead of showing anything fake. */
export function StepUnavailable({ projectId, step }: { projectId: string; step: StepId }) {
  const project = useResource((signal) => projectsApi.get(projectId, { signal }), [projectId]);
  useProjectHeader(project.data, step);
  const label = STEPS.find((s) => s.id === step)?.label ?? step;
  if (project.error) return <ErrorState error={project.error} onRetry={project.reload} actions={<BackHome />} />;
  return (
    <EmptyState
      icon="lock"
      title={`${label} isn’t available yet`}
      actions={
        <button type="button" className="btn btn-primary" onClick={() => navigate(paths.project(projectId, 'story'))}>
          Go to your story
        </button>
      }
    >
      This step opens in a later release. Your project is saved, and you can keep working on the story.
    </EmptyState>
  );
}
