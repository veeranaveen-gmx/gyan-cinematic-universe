import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The deadline that model calls made on behalf of one request or job must respect. Interactive requests get a
 * budget shorter than the browser's own timeout, so a slow model never outlives the request that asked for it;
 * a job passes pg-boss's signal, which fires when the job expires, so an expired job stops instead of running twice.
 */
const scope = new AsyncLocalStorage<{ signal: AbortSignal }>();

/** Interactive model work (answers, edit proposals) must finish inside this; the browser waits 75 s. */
export const INTERACTIVE_DEADLINE_MS = 60_000;

export function runWithSignal<T>(signal: AbortSignal, fn: () => T): T {
  return scope.run({ signal }, fn);
}

export function currentSignal(): AbortSignal | undefined {
  return scope.getStore()?.signal;
}
