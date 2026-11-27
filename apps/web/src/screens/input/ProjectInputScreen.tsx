import type { FORMATS } from '@gcu/shared';
import { UpdateProjectRequest, type ProjectView } from '@gcu/shared';
import { useEffect, useRef, useState } from 'react';
import { projectsApi } from '../../api/endpoints';
import { ApiError, isAbortError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { ErrorState, InlineError, LoadingState } from '../../components/States';
import { navigate, paths } from '../../router';
import { useApp } from '../../state/AppContext';
import { useResource } from '../../state/useResource';
import { useProjectHeader } from '../ProjectRoutes';
import { INTERVIEW_DECIDES, ProjectSettingsCard, type SettingsValues } from './InputParts';

const AUTOSAVE_DELAY_MS = 600;

function valuesOf(p: ProjectView): SettingsValues {
  return { title: p.title, format: p.format ?? INTERVIEW_DECIDES, detail: p.detailLevel };
}

/** An existing project's Input step: its inputs are fixed, but title, format and detail autosave as you change them. */
export function ProjectInputScreen({ projectId }: { projectId: string }) {
  const project = useResource((signal) => projectsApi.get(projectId, { signal }), [projectId]);
  useProjectHeader(project.data, 'input');

  if (project.error && !project.data) {
    return (
      <ErrorState
        error={project.error}
        onRetry={project.reload}
        actions={
          <button type="button" className="btn" onClick={() => navigate(paths.dashboard())}>
            All projects
          </button>
        }
      />
    );
  }
  if (!project.data) return <LoadingState label="Opening your project…" />;
  return <Editor project={project.data} onSaved={project.set} />;
}

function Editor({ project, onSaved }: { project: ProjectView; onSaved: (p: ProjectView) => void }) {
  const { queue } = useApp();
  const [values, setValues] = useState<SettingsValues>(() => valuesOf(project));
  const [error, setError] = useState<unknown>(null);
  const dirty = useRef<Partial<SettingsValues>>({});
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(timer.current), []);

  const flush = () => {
    const changes = dirty.current;
    dirty.current = {};
    const body: UpdateProjectRequest = {};
    if (changes.title !== undefined) body.title = changes.title.trim();
    if (changes.format !== undefined) {
      body.format = changes.format === INTERVIEW_DECIDES ? null : (changes.format as (typeof FORMATS)[number]);
    }
    if (changes.detail !== undefined) body.detailLevel = changes.detail;
    const parsed = UpdateProjectRequest.safeParse(body);
    if (!parsed.success) {
      setError(
        new ApiError({
          status: 422,
          code: 'validation_failed',
          title: 'Give your project a title (up to 120 characters).',
        }),
      );
      return;
    }
    if (Object.keys(parsed.data).length === 0) return;
    queue
      .enqueue({
        label: 'your project settings',
        // Each field saves on its own key, so a newer title replaces a queued older one but never a format change.
        coalesceKey: `project:${project.id}:${Object.keys(parsed.data).sort().join(',')}`,
        run: ({ idempotencyKey, signal }) => projectsApi.update(project.id, parsed.data, { idempotencyKey, signal }),
      })
      .then(onSaved, (e) => !isAbortError(e) && setError(e));
  };

  const onChange = (patch: Partial<SettingsValues>) => {
    setError(null);
    setValues((v) => ({ ...v, ...patch }));
    dirty.current = { ...dirty.current, ...patch };
    clearTimeout(timer.current);
    // Typing waits for a pause; a select or toggle saves at once.
    timer.current = setTimeout(flush, patch.title !== undefined ? AUTOSAVE_DELAY_MS : 0);
  };

  const titleError = error instanceof ApiError ? (error.fieldMessage('title') ?? undefined) : undefined;

  return (
    <section>
      <div className="page-head">
        <div>
          <h1>Your input</h1>
          <p>
            {project.entryPath === 'idea'
              ? 'This project started from your idea. Change the title, format or detail level here; every change saves as you go.'
              : 'This project started from your finished story. Change the title, format or detail level here; every change saves as you go.'}
          </p>
        </div>
      </div>
      <div className="input-layout" style={{ marginTop: 0 }}>
        <div className="stack gap-16">
          <div className="callout ok">
            <Icon name="check-circle" />
            <div>
              <b>Your inputs are in.</b>{' '}
              {project.entryPath === 'idea'
                ? 'We used your idea and any voice notes to draft the story. Shape it further on the Story step.'
                : 'We read your story and any voice notes when the project started.'}
            </div>
          </div>
          <div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate(paths.project(project.id, 'story'))}
            >
              Go to your story <Icon name="arrow-right" />
            </button>
          </div>
          {error && !titleError ? <InlineError error={error} /> : null}
        </div>
        <aside className="sticky-side">
          <ProjectSettingsCard values={values} onChange={onChange} titleError={titleError} />
        </aside>
      </div>
    </section>
  );
}
