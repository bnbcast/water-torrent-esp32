import { useCallback, useState } from 'react';

/**
 * Boolean state persisted to localStorage as '1'/'0'.
 * '1' -> true, '0' -> false, missing/other -> `initial` (default true).
 * Storage access is guarded (typeof window + try/catch) for SSR/tests.
 * Setter accepts a value or updater `(prev) => next`, like useState.
 *
 * @example const [autoRotate, setAutoRotate] = useStoredBool('toren-tank3d-rotate');
 * @example const [autoPing, setAutoPing] = useStoredBool('toren-us-ping-auto', false);
 */
export function useStoredBool(key, initial = true) {
  const [value, setState] = useState(() => {
    if (typeof window === 'undefined') return !!initial;
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch {
      // Storage unavailable; fall through to initial.
    }
    return !!initial;
  });

  const setValue = useCallback((next) => {
    setState((prev) => {
      const bool = !!(typeof next === 'function' ? next(prev) : next);
      if (typeof window !== 'undefined') {
        try { window.localStorage.setItem(key, bool ? '1' : '0'); } catch { /* ignore */ }
      }
      return bool;
    });
  }, [key]);

  return [value, setValue];
}
