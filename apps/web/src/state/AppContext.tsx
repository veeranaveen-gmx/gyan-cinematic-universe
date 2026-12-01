import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { meApi, settingsApi } from '../api/endpoints';
import type { ProjectStage } from '@gcu/shared';
import type { BudgetResponse, MeView } from '../api/settings-types';
import { addNavigationGuard } from '../router';
import type { StepId } from './stages';
import { useResource, type Resource } from './useResource';
import { WriteQueue, type QueueSnapshot } from './writeQueue';

interface AppState {
  queue: WriteQueue;
  me: Resource<MeView>;
  budget: Resource<BudgetResponse>;
  /** The project open in the shell (for the header and the budget card's "This project" line). */
  openProject: OpenProject | null;
  setOpenProject: (p: OpenProject | null) => void;
  /** Whether each bonus step is finished, per project: drives the header's ticks for Look and Voice. */
  trackDone: Record<string, Partial<Record<TrackId, boolean>>>;
  reportTrack: (projectId: string, track: TrackId, done: boolean) => void;
}

export type TrackId = 'look' | 'voice';

/** What the header and sidebar show about the open project. Primitives only, so screens can set it from effects. */
export interface OpenProject {
  /** Null on the new-project form, before the project exists. */
  id: string | null;
  title: string;
  costUsd: number | null;
  stage: ProjectStage | null;
  approvedStoryVersion: number | null;
  screen: StepId;
}

const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}

export function useSaveStatus(): QueueSnapshot {
  const { queue } = useApp();
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot);
}

export function AppProvider({
  children,
  queue: given,
  isAdmin = true,
}: {
  children: ReactNode;
  queue?: WriteQueue;
  /** The team budget is an admin view; members never request it. */
  isAdmin?: boolean;
}) {
  const queue = useMemo(() => given ?? new WriteQueue(), [given]);
  const me = useResource((signal) => meApi.get({ signal }), []);
  const budget = useResource(isAdmin ? (signal) => settingsApi.budget({ signal }) : null, [isAdmin]);
  const [openProject, setOpenProject] = useState<OpenProject | null>(null);
  const [trackDone, setTrackDone] = useState<AppState['trackDone']>({});
  const reportTrack = useCallback(
    (projectId: string, track: TrackId, done: boolean) =>
      setTrackDone((prev) =>
        prev[projectId]?.[track] === done ? prev : { ...prev, [projectId]: { ...prev[projectId], [track]: done } },
      ),
    [],
  );

  // Unsaved writes must never be lost silently: warn before closing the tab or leaving in-app.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!queue.hasPending()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const removeGuard = addNavigationGuard(
      () => !queue.hasPending() || window.confirm('Some changes are still saving. Leave anyway?'),
    );
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      removeGuard();
    };
  }, [queue]);

  // Screens set this from effects; skip identical values so re-renders don't loop.
  const setOpen = useCallback(
    (p: OpenProject | null) =>
      setOpenProject((prev) =>
        prev && p && (Object.keys(p) as Array<keyof OpenProject>).every((k) => prev[k] === p[k]) ? prev : p,
      ),
    [],
  );

  return (
    <AppContext.Provider value={{ queue, me, budget, openProject, setOpenProject: setOpen, trackDone, reportTrack }}>
      {children}
    </AppContext.Provider>
  );
}
