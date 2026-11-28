import { useSyncExternalStore, type MouseEvent } from 'react';
import { isStepId, type StepId } from './state/stages';

/** A deliberately small history router: the app has a handful of routes and the server falls back to index.html. */
const listeners = new Set<() => void>();

function subscribe(fn: () => void) {
  listeners.add(fn);
  window.addEventListener('popstate', fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('popstate', fn);
  };
}

const getPath = () => window.location.pathname;

export function usePath(): string {
  return useSyncExternalStore(subscribe, getPath, () => '/');
}

/** Guards run before leaving a page with unsaved work; returning false cancels the navigation. */
const guards = new Set<() => boolean>();
export function addNavigationGuard(fn: () => boolean): () => void {
  guards.add(fn);
  return () => guards.delete(fn);
}

export function navigate(path: string, { replace = false } = {}): void {
  if (path === getPath()) return;
  for (const g of guards) if (!g()) return;
  if (replace) window.history.replaceState(null, '', path);
  else window.history.pushState(null, '', path);
  listeners.forEach((l) => l());
  window.scrollTo({ top: 0 });
}

/** For anchors: keep native behaviour for modified clicks (new tab), route in-app otherwise. */
export function onLinkClick(e: MouseEvent<HTMLAnchorElement>, path: string): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(path);
}

export const SETTINGS_TABS = ['profile', 'providers', 'roles', 'defaults', 'budget'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export type Route =
  | { name: 'dashboard' }
  | { name: 'new' }
  | { name: 'project'; projectId: string; step: StepId | null }
  | { name: 'settings'; tab: SettingsTab }
  | { name: 'users' }
  | { name: 'not-found' };

export function parseRoute(path: string): Route {
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length === 0) return { name: 'dashboard' };
  if (parts[0] === 'new' && parts.length === 1) return { name: 'new' };
  if (parts[0] === 'users' && parts.length === 1) return { name: 'users' };
  // Signed in, the sign-in addresses lead home.
  if ((parts[0] === 'login' || parts[0] === 'signup') && parts.length === 1) return { name: 'dashboard' };
  if (parts[0] === 'projects' && parts[1] && parts.length <= 3) {
    const step = parts[2];
    if (step === undefined) return { name: 'project', projectId: parts[1], step: null };
    if (isStepId(step)) return { name: 'project', projectId: parts[1], step };
  }
  if (parts[0] === 'settings' && parts.length <= 2) {
    const tab = parts[1] ?? 'profile';
    if ((SETTINGS_TABS as readonly string[]).includes(tab)) return { name: 'settings', tab: tab as SettingsTab };
  }
  return { name: 'not-found' };
}

export const paths = {
  dashboard: () => '/',
  newProject: () => '/new',
  project: (id: string, step?: StepId) => `/projects/${encodeURIComponent(id)}${step ? `/${step}` : ''}`,
  settings: (tab: SettingsTab = 'profile') => `/settings/${tab}`,
  users: () => '/users',
};
