import { useCallback, useEffect, useState } from 'react';
import { parseHashView, hashForView, VIEW_DASHBOARD } from '../lib/viewRouter.js';

function getCurrentHash() {
  if (typeof window === 'undefined' || !window.location) return '';
  return window.location.hash || '';
}

/**
 * Navigate to a view by setting `window.location.hash`.
 * String view names only; non-strings are a no-op. `'dashboard'`
 * (VIEW_DASHBOARD) uses the default dashboard hash via hashForView.
 * SSR-safe: no-op when `window` is undefined.
 *
 * @param {string} view
 */
export function navigateToView(view) {
  if (typeof window === 'undefined' || !window.location) return;
  if (typeof view !== 'string') return;
  window.location.hash = hashForView(view === VIEW_DASHBOARD ? VIEW_DASHBOARD : view);
}

/**
 * Current view from the URL hash, kept in sync via `hashchange`.
 * Initial state is parsed from `window.location.hash` (guarded for SSR,
 * falling back to the dashboard view). Listener is cleaned up on unmount.
 *
 * @example const [view, navigate] = useHashView();
 * @example navigate('tank3d'); navigate('dashboard');
 * @returns {[string, (target: string) => void]}
 */
export function useHashView() {
  const [view, setView] = useState(() => parseHashView(getCurrentHash()));

  useEffect(() => {
    if (typeof window === 'undefined' || !window.location) return undefined;
    const onHashChange = () => setView(parseHashView(window.location.hash));
    onHashChange();
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((target) => {
    if (typeof target !== 'string') return;
    navigateToView(target);
    // Sync immediately in case no hashchange fires (e.g. hash unchanged).
    setView(parseHashView(hashForView(target === VIEW_DASHBOARD ? VIEW_DASHBOARD : target)));
  }, []);

  return [view, navigate];
}
