import type { ReactNode } from 'react';
import { ApiError, describeError, isModelsNotReady } from '../api/problem';
import { navigate, paths } from '../router';
import { Icon, Typing, type IconName } from './Icon';

/** The mock's `.card.empty` block, used for empty, loading and error states alike. */
export function EmptyState({
  icon = 'film',
  title,
  children,
  actions,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="card empty">
      <div className="ill">
        <Icon name={icon} size={28} />
      </div>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {actions}
    </div>
  );
}

export function LoadingState({ label }: { label: string }) {
  return (
    <div className="card empty" role="status" aria-live="polite">
      <Typing />
      <p>{label}</p>
    </div>
  );
}

/** Shows the problem's title (and detail) with a retry; a 404 gets a plain "not found" wording. */
export function ErrorState({
  error,
  onRetry,
  title,
  actions,
}: {
  error: unknown;
  onRetry?: () => void;
  title?: string;
  actions?: ReactNode;
}) {
  const api = error instanceof ApiError ? error : null;
  const heading =
    title ??
    (api?.status === 404 ? 'We couldn’t find that' : api?.status === 403 ? 'No access' : 'Something went wrong');
  return (
    <div className="card empty" role="alert">
      <div className="ill">
        <Icon name="alert" size={28} />
      </div>
      <h2>{heading}</h2>
      <p>
        <ErrorText error={error} />
      </p>
      <div className="row">
        {onRetry && (
          <button type="button" className="btn btn-primary" onClick={onRetry}>
            Try again
          </button>
        )}
        {actions}
      </div>
    </div>
  );
}

/** An inline error line under a form or control. */
export function InlineError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="callout bad" role="alert">
      <Icon name="alert" size={16} />
      <span>
        <ErrorText error={error} />
      </span>
    </div>
  );
}

/** Opens Settings → Providers, where a workspace admin connects a model provider. */
export function SettingsLink({ children = 'Connect a provider in Settings' }: { children?: ReactNode }) {
  return (
    <button type="button" className="link-btn" onClick={() => navigate(paths.settings('providers'))}>
      {children}
    </button>
  );
}

/** The problem's message; when the AI models aren't set up, also the way to fix it. */
export function ErrorText({ error }: { error: unknown }) {
  return (
    <>
      {describeError(error)}
      {isModelsNotReady(error) && (
        <>
          {' '}
          <SettingsLink />.
        </>
      )}
    </>
  );
}
