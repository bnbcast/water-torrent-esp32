/**
 * Pure helpers for dedicated-page hash routing.
 *
 * Views:
 * - VIEW_DASHBOARD ('dashboard'): the default summary/history dashboard.
 * - VIEW_TANK3D ('tank3d'): the dedicated 3D tank page.
 * - VIEW_ULTRASONIC ('ultrasonic'): the dedicated ultrasonic page.
 *
 * parseHashView(hash) rules:
 * - '#/3d' or '#3d' -> VIEW_TANK3D ('tank3d')
 * - '#/ultrasonic' or '#/us' -> VIEW_ULTRASONIC ('ultrasonic')
 *   ('#us' is also accepted as the same alias without the slash.)
 * - Anything else -> VIEW_DASHBOARD ('dashboard'), including
 *   '#ringkasan', '#riwayat', '', null, undefined, and unknown hashes.
 * Matching is case-insensitive and ignores surrounding whitespace and a
 * single trailing slash.
 *
 * hashForView(view) rules:
 * - VIEW_TANK3D -> '#/3d'
 * - VIEW_ULTRASONIC -> '#/ultrasonic'
 * - VIEW_DASHBOARD (and any unknown view) -> '#ringkasan'
 *
 * isPageView(view) rules:
 * - Returns true for every view except VIEW_DASHBOARD ('dashboard'),
 *   i.e. the dedicated tank3d and ultrasonic pages.
 */

export const VIEW_DASHBOARD = 'dashboard';
export const VIEW_TANK3D = 'tank3d';
export const VIEW_ULTRASONIC = 'ultrasonic';
export const VIEW_LOG = 'log';
export const VIEW_HISTORY = 'history';

export function parseHashView(hash) {
  if (typeof hash !== 'string') return VIEW_DASHBOARD;
  const token = hash.trim().toLowerCase().replace(/^#\/?/, '').replace(/\/$/, '');
  if (token === '3d') return VIEW_TANK3D;
  if (token === 'log') return VIEW_LOG;
  if (token === 'histori' || token === 'history') return VIEW_HISTORY;
  if (token === 'ultrasonic' || token === 'us') return VIEW_ULTRASONIC;
  return VIEW_DASHBOARD;
}

export function hashForView(view) {
  if (view === VIEW_TANK3D) return '#/3d';
  if (view === VIEW_LOG) return '#/log';
  if (view === VIEW_HISTORY) return '#/histori';
  if (view === VIEW_ULTRASONIC) return '#/ultrasonic';
  return '#ringkasan';
}

export function isPageView(view) {
  return view !== VIEW_DASHBOARD;
}
