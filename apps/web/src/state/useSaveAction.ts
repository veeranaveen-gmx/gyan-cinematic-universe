import { useCallback, useRef, useState } from 'react';
import { newIdempotencyKey } from '../api/client';
import { ApiError, isAbortError } from '../api/problem';

/**
 * An explicit "Save" button's request. The idempotency key stays the same while the user retries the same
 * draft after a transient failure, and is renewed after a success or when the draft changes (`forget`).
 */
export function useSaveAction() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = useRef<string | null>(null);

  const run = useCallback(async <T>(write: (idempotencyKey: string) => Promise<T>): Promise<T | undefined> => {
    key.current ??= newIdempotencyKey();
    setSaving(true);
    setError(null);
    try {
      const result = await write(key.current);
      key.current = null;
      return result;
    } catch (e) {
      if (!isAbortError(e)) setError(e);
      if (!(e instanceof ApiError && e.transient)) key.current = null;
      return undefined;
    } finally {
      setSaving(false);
    }
  }, []);

  const forget = useCallback(() => {
    key.current = null;
    setError(null);
  }, []);

  return { run, saving, error, setError, forget };
}
