import type { SessionResponse, SessionUser } from '@gcu/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { onSessionLost } from '../api/client';
import { authApi } from '../api/endpoints';

export type Tracks = NonNullable<SessionResponse['tracks']>;
export const ALL_TRACKS: Tracks = { look: true, voice: true };

interface SessionState {
  /** undefined while the first check runs; null when nobody is signed in. */
  user: SessionUser | null | undefined;
  /** Bonus steps this deployment has switched on. */
  tracks: Tracks;
  /** The first check failed (API unreachable); the gate offers a retry. */
  error: unknown;
  setUser: (user: SessionUser | null) => void;
  refresh: () => void;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside <SessionProvider>');
  return ctx;
}

/** The signed-in user, for screens inside the gate, where there always is one. */
export function useUser(): SessionUser {
  const { user } = useSession();
  if (!user) throw new Error('useUser is only for screens shown to a signed-in user');
  return user;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const [tracks, setTracks] = useState<Tracks>(ALL_TRACKS);

  const refresh = useCallback(() => {
    setError(undefined);
    authApi.session().then(
      (res) => {
        setUser(res.user);
        setTracks(res.tracks ?? ALL_TRACKS);
      },
      (e: unknown) => setError(e),
    );
  }, []);

  useEffect(() => {
    refresh();
    // A 401 or 403 from any call means the session ended or changed (expired, blocked, signed out in another tab).
    return onSessionLost(refresh);
  }, [refresh]);

  const signOut = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      // The next person to sign in starts at the home page, not on whatever page the last one left open.
      window.history.replaceState(null, '', '/login');
      setUser(null);
    }
  }, []);

  const value = useMemo(
    () => ({ user, tracks, error, setUser, refresh, signOut }),
    [user, tracks, error, refresh, signOut],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
