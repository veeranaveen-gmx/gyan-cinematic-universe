import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError } from '../api/problem';

export interface Resource<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  /** Refetches; earlier in-flight loads are cancelled so a slow old answer never overwrites a newer one. */
  reload: () => void;
  /** Replaces the data with a write's response, cancelling any in-flight read that predates it. */
  set: (value: T) => void;
}

/** Loads one API resource with loading, error and cancellation handled the same way everywhere. */
export function useResource<T>(
  load: ((signal: AbortSignal) => Promise<T>) | null,
  deps: readonly unknown[],
): Resource<T> {
  const [state, setState] = useState<{ data: T | undefined; error: unknown; loading: boolean }>({
    data: undefined,
    error: undefined,
    loading: load !== null,
  });
  const controller = useRef<AbortController | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(() => {
    const fn = loadRef.current;
    controller.current?.abort();
    if (!fn) return;
    const c = new AbortController();
    controller.current = c;
    setState((s) => ({ ...s, loading: true }));
    fn(c.signal).then(
      (data) => !c.signal.aborted && setState({ data, error: undefined, loading: false }),
      (error) => {
        if (c.signal.aborted || isAbortError(error)) return;
        setState((s) => ({ data: s.data, error, loading: false }));
      },
    );
  }, []);

  const set = useCallback((value: T) => {
    controller.current?.abort();
    setState({ data: value, error: undefined, loading: false });
  }, []);

  useEffect(() => {
    setState({ data: undefined, error: undefined, loading: loadRef.current !== null });
    reload();
    return () => controller.current?.abort();
    // Callers pass the inputs of `load` as deps; `load` itself is read through a ref.
  }, deps);

  return { ...state, reload, set };
}
