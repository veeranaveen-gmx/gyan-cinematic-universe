import { PASSWORD_MIN_LENGTH } from '@gcu/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { authApi } from '../../api/endpoints';
import { ApiError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { ErrorText } from '../../components/States';
import { navigate } from '../../router';
import { useSession } from '../../state/session';

export const AUTH_PATHS = { login: '/login', signup: '/signup' } as const;

function AuthFrame({ title, sub, children }: { title: string; sub: ReactNode; children: ReactNode }) {
  return (
    <main className="auth-page" id="main">
      <div className="auth-card card">
        <div className="brand auth-brand">
          <div className="brand-mark">
            <Icon name="film" size={18} />
          </div>
          <div>
            <b>GMX Cinematic Universe</b>
            <span>Story &amp; shot planner</span>
          </div>
        </div>
        <h1>{title}</h1>
        <p className="muted">{sub}</p>
        {children}
      </div>
    </main>
  );
}

/** Sign in, or create an account that an admin then approves. Shown for every address while signed out. */
export function AuthScreen({ mode }: { mode: 'login' | 'signup' }) {
  const { setUser } = useSession();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [mismatch, setMismatch] = useState(false);

  const switchTo = (to: 'login' | 'signup') => {
    setError(undefined);
    setMismatch(false);
    navigate(AUTH_PATHS[to], { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (mode === 'signup' && password !== confirm) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    setBusy(true);
    setError(undefined);
    try {
      const res =
        mode === 'login' ? await authApi.login({ email, password }) : await authApi.signup({ name, email, password });
      // Into the app at its home page; the sign-in address itself is not a page of the app.
      if (window.location.pathname === AUTH_PATHS.login || window.location.pathname === AUTH_PATHS.signup) {
        navigate('/', { replace: true });
      }
      setUser(res.user);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const field = (path: string) => (error instanceof ApiError ? error.fieldMessage(path) : undefined);
  const formError = error instanceof ApiError && error.fieldErrors.length > 0 ? undefined : error;

  return (
    <AuthFrame
      title={mode === 'login' ? 'Sign in' : 'Create your account'}
      sub={
        mode === 'login'
          ? 'Plan stories and shot lists with your team.'
          : 'An admin approves new accounts before they can open the workspace.'
      }
    >
      <form className="stack gap-16 mt-16" onSubmit={(e) => void submit(e)} noValidate>
        {mode === 'signup' && (
          <div className="field">
            <label htmlFor="a-name">Full name</label>
            <input
              id="a-name"
              className={`input${field('name') ? ' invalid' : ''}`}
              autoComplete="name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              required
            />
            {field('name') && <span className="hint bad">{field('name')}</span>}
          </div>
        )}
        <div className="field">
          <label htmlFor="a-email">Email</label>
          <input
            id="a-email"
            className={`input${field('email') ? ' invalid' : ''}`}
            type="email"
            autoComplete={mode === 'login' ? 'username' : 'email'}
            inputMode="email"
            value={email}
            maxLength={254}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
          />
          {field('email') && <span className="hint bad">{field('email')}</span>}
        </div>
        <div className="field">
          <label htmlFor="a-password">Password</label>
          <input
            id="a-password"
            className={`input${field('password') ? ' invalid' : ''}`}
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            value={password}
            maxLength={200}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          {field('password') ? (
            <span className="hint bad">{field('password')}</span>
          ) : (
            mode === 'signup' && (
              <span className="hint">At least {PASSWORD_MIN_LENGTH} characters, with a letter and a digit.</span>
            )
          )}
        </div>
        {mode === 'signup' && (
          <div className="field">
            <label htmlFor="a-confirm">Confirm password</label>
            <input
              id="a-confirm"
              className={`input${mismatch ? ' invalid' : ''}`}
              type="password"
              autoComplete="new-password"
              value={confirm}
              maxLength={200}
              onChange={(e) => setConfirm(e.target.value)}
              required
            />
            {mismatch && <span className="hint bad">The passwords don’t match.</span>}
          </div>
        )}
        {formError !== undefined && (
          <div className="callout warn" role="alert">
            <Icon name="alert" size={16} />
            <ErrorText error={formError} />
          </div>
        )}
        <button type="submit" className="btn btn-primary btn-lg" disabled={busy}>
          {busy
            ? mode === 'login'
              ? 'Signing in…'
              : 'Creating account…'
            : mode === 'login'
              ? 'Sign in'
              : 'Create account'}
        </button>
      </form>
      <p className="auth-foot">
        {mode === 'login' ? (
          <>
            New here?{' '}
            <button type="button" className="link-btn" onClick={() => switchTo('signup')}>
              Create an account
            </button>
          </>
        ) : (
          <>
            Already have an account?{' '}
            <button type="button" className="link-btn" onClick={() => switchTo('login')}>
              Sign in
            </button>
          </>
        )}
      </p>
    </AuthFrame>
  );
}

/** A signed-up account that an admin has not approved yet. */
export function PendingScreen() {
  const { user, refresh, signOut } = useSession();
  return (
    <AuthFrame title="Waiting for approval" sub={<>Thanks for signing up, {user?.name}.</>}>
      <div className="callout mt-16">
        <Icon name="clock" size={16} />
        <span>
          An admin needs to approve <b>{user?.email}</b> before you can open the workspace. Check back after they have.
        </span>
      </div>
      <div className="row gap-8 mt-16">
        <button type="button" className="btn btn-primary" onClick={refresh}>
          Check again
        </button>
        <button type="button" className="btn" onClick={() => void signOut()}>
          <Icon name="logout" size={16} />
          Sign out
        </button>
      </div>
    </AuthFrame>
  );
}
