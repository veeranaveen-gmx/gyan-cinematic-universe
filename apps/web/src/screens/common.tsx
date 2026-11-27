import type { ProjectView } from '@gcu/shared';
import { useState, type ReactNode } from 'react';
import { projectsApi } from '../api/endpoints';
import { isAbortError, isModelsNotReadyCode } from '../api/problem';
import { Icon } from '../components/Icon';
import { ErrorText, SettingsLink } from '../components/States';
import { capitalise } from '../lib/format';
import { navigate, paths } from '../router';
import { useApp } from '../state/AppContext';
import type { Workspace } from '../state/useProjectWorkspace';

export function PageHead({ title, text, actions }: { title: string; text: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{text}</p>
      </div>
      {actions}
    </div>
  );
}

export function BackHome() {
  return (
    <button type="button" className="btn" onClick={() => navigate(paths.dashboard())}>
      All projects
    </button>
  );
}

/** Stages whose background step can be re-run with POST /v1/projects/:id/retry. */
const RETRYABLE = new Set(['INTAKE', 'EXTRACTING', 'PLANNING', 'WRITING_SHOTS', 'VALIDATING', 'LOCKED', 'RENDERING']);

/**
 * A background step failed after its retries (`project.problem`). Says what happened, links to Settings when the
 * AI models aren't set up, and offers to run the step again.
 */
export function ProblemCallout({ project, ws }: { project: ProjectView; ws: Workspace }) {
  const { queue } = useApp();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!project.problem) return null;
  const modelsMissing = isModelsNotReadyCode(project.problem.code);
  const canRetry = RETRYABLE.has(project.stage);

  const retry = async () => {
    setRetrying(true);
    setError(null);
    try {
      const next = await queue.enqueue({
        label: 'your retry',
        run: ({ idempotencyKey, signal }) => projectsApi.retry(project.id, { idempotencyKey, signal }),
      });
      ws.apply({ project: next });
      ws.refresh();
    } catch (e) {
      if (!isAbortError(e)) setError(e);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="callout warn" role="alert" style={{ marginBottom: 16 }}>
      <Icon name="alert" />
      <div className="stack gap-8" style={{ flex: 1 }}>
        <div>
          <b>This needs you.</b> {capitalise(project.problem.message)}
          {modelsMissing && (
            <>
              {' '}
              <SettingsLink>Connect an AI provider in Settings</SettingsLink>
              {canRetry ? ', then try again.' : '.'}
            </>
          )}
        </div>
        {error ? (
          <span className="field-error">
            <ErrorText error={error} />
          </span>
        ) : null}
      </div>
      {canRetry && (
        <button type="button" className="btn btn-sm" disabled={retrying} onClick={() => void retry()}>
          {retrying ? 'Retrying…' : 'Try again'}
        </button>
      )}
    </div>
  );
}
