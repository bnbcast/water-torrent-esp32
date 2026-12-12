/**
 * Pure bench-mode helpers for UltrasonicTestPage state.
 *
 * Modes:
 * - MODE_LIVE ('live'): use the measured sensor distanceCm.
 * - MODE_MANUAL ('manual'): use the operator-entered manualCm, clamped
 *   via clampManualCm from ultrasonicTestMath.js (10..400 cm).
 *
 * resolveBenchDistance({ mode, manualCm, distanceCm }):
 * - manual -> clampManualCm(manualCm) (manual takes precedence over live).
 * - live (and any unknown/missing mode, the default) -> distanceCm when
 *   finite, otherwise null. A missing/invalid input object -> null.
 *
 * nextSweepCm(currentCm, setpoints):
 * - Setpoints are expected in ascending sweep order (the page's constant
 *   list); non-finite entries are ignored.
 * - Returns the first setpoint strictly greater than currentCm, wrapping
 *   to the first setpoint when none is greater.
 * - Invalid (non-finite) currentCm -> first setpoint.
 * - No valid setpoints (empty/non-array/all non-finite) -> null.
 *
 * createSweepState(startCm, setpoints?):
 * - Returns a fresh { index } sweep state (index is the only field).
 * - With a setpoints array, index is the position of startCm in it, or 0
 *   when startCm is not found. Without setpoints, index is 0 (sweep has
 *   not advanced yet; startCm is the value shown before the first step).
 * - Also tolerates the swapped (setpoints, startCm) call order.
 *
 * nextSweepIndex(i, len):
 * - Cyclic successor index: ((i + 1) mod len), normalized for negatives.
 * - Invalid i or invalid/non-positive len -> 0.
 */

import { clampManualCm } from './ultrasonicTestMath.js';

export const MODE_LIVE = 'live';
export const MODE_MANUAL = 'manual';

/** Effective bench distance in cm, or null when no valid distance exists. */
export function resolveBenchDistance(input) {
  const { mode, manualCm, distanceCm } = input ?? {};
  if (mode === MODE_MANUAL) return clampManualCm(manualCm);
  return Number.isFinite(distanceCm) ? distanceCm : null;
}

/** Next sweep setpoint above currentCm, wrapping to the first setpoint. */
export function nextSweepCm(currentCm, setpoints) {
  const valid = Array.isArray(setpoints) ? setpoints.filter(Number.isFinite) : [];
  if (valid.length === 0) return null;
  if (!Number.isFinite(currentCm)) return valid[0];
  const next = valid.find((v) => v > currentCm);
  return next ?? valid[0];
}

/** Cyclic successor of index i within a list of length len. */
export function nextSweepIndex(i, len) {
  const n = Math.floor(len);
  if (!Number.isFinite(i) || !Number.isFinite(len) || n <= 0) return 0;
  const cur = Math.floor(i);
  return (((cur + 1) % n) + n) % n;
}

/** Initial sweep state: { index } positioned at startCm when possible. */
export function createSweepState(startCm, setpoints) {
  let start = startCm;
  let points = setpoints;
  if (Array.isArray(startCm) && !Array.isArray(setpoints)) {
    points = startCm;
    start = setpoints;
  }
  if (!Array.isArray(points)) return { index: 0 };
  const idx = points.findIndex((v) => Number.isFinite(v) && v === start);
  return { index: idx > 0 ? idx : 0 };
}
