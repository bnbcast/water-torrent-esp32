// Pure math utilities for the ultrasonic test panel (manual distance + sweep).
// No DOM/React dependencies: safe to import from Node tests and the UI alike.
// All functions are null-safe and never throw: non-finite / non-number inputs
// return null (or the documented idle/default result) instead of propagating
// NaN. Distances are in centimetres (cm) unless a function says otherwise.

/** Minimum manual test distance, cm. */
export const MANUAL_MIN_CM = 10;

/** Maximum manual test distance, cm. */
export const MANUAL_MAX_CM = 400;

/** Sweep setpoints, cm, stepped through in order. */
export const SWEEP_SETPOINTS = [10, 50, 100, 200, 300, 400];

// Firmware assumes AIR_TEMP_CELSIUS = 28 °C (348.268 m/s) with no fallback;
// mirror that when tempC is absent instead of the generic 343 m/s (≈20 °C).
const DEFAULT_SOUND_SPEED_MS = 348.268;
const DEFAULT_ONE_WAY_MS = 900;

/**
 * Speed of sound in air, m/s, from air temperature tempC (°C):
 *   331.3 + 0.606 * tempC
 * Falls back to the firmware-assumed 28 °C (348.268 m/s) when tempC is not a finite number.
 */
export function soundSpeedMs(tempC) {
  return Number.isFinite(tempC) ? 331.3 + 0.606 * tempC : DEFAULT_SOUND_SPEED_MS;
}

/**
 * Round-trip echo time for a target at distanceCm (cm), in microseconds (µs):
 *   2 * (distanceCm / 100) / soundSpeed * 1e6
 * using soundSpeedMs(tempC) (firmware-assumed 28 °C when tempC is omitted/non-finite).
 * Returns null when distanceCm is not a finite number or is < 0, or when the
 * computed sound speed is not positive (absurd temperature input).
 */
export function echoTimeUs(distanceCm, tempC) {
  if (!Number.isFinite(distanceCm) || distanceCm < 0) return null;
  const c = soundSpeedMs(tempC);
  if (!Number.isFinite(c) || c <= 0) return null;
  return (2 * (distanceCm / 100) / c) * 1e6;
}

/**
 * Clamp a manual test distance (cm) to MANUAL_MIN_CM..MANUAL_MAX_CM.
 * Returns null for null/undefined/NaN/non-finite/non-number input.
 */
export function clampManualCm(v) {
  if (!Number.isFinite(v)) return null;
  return Math.min(MANUAL_MAX_CM, Math.max(MANUAL_MIN_CM, v));
}

/**
 * Phase of a pulse animation at elapsedMs (ms) into one out-and-back cycle
 * of total duration 2 * oneWayMs (default oneWayMs = 900 ms per leg):
 *   elapsedMs < 0 or non-finite          -> { dir: 'idle', t: 0 }
 *   0 <= elapsedMs < oneWayMs            -> { dir: 'out',  t: elapsedMs / (2 * oneWayMs) }
 *   oneWayMs <= elapsedMs < 2 * oneWayMs -> { dir: 'back', t: elapsedMs / (2 * oneWayMs) }
 *   elapsedMs >= 2 * oneWayMs            -> { dir: 'idle', t: 1 }
 * t is the overall cycle progress, unitless 0..1.
 * A non-finite or non-positive oneWayMs falls back to the 900 ms default.
 */
export function pulsePhase(elapsedMs, oneWayMs = DEFAULT_ONE_WAY_MS) {
  const oneWay =
    Number.isFinite(oneWayMs) && oneWayMs > 0 ? oneWayMs : DEFAULT_ONE_WAY_MS;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return { dir: 'idle', t: 0 };
  const total = 2 * oneWay;
  if (elapsedMs >= total) return { dir: 'idle', t: 1 };
  return {
    dir: elapsedMs < oneWay ? 'out' : 'back',
    t: elapsedMs / total,
  };
}

/**
 * Expanding-ring radius at progress phaseT (unitless, clamped to 0..1),
 * eased with easeOutCubic: 1 - (1 - t)^3.
 * Returns maxRadiusCm * eased — so phaseT 0 -> 0 and phaseT 1 -> maxRadiusCm.
 * The result carries the same unit as maxRadiusCm (cm in this module).
 * Returns null when phaseT or maxRadiusCm is not a finite number, or when
 * maxRadiusCm < 0.
 */
export function ringRadiusAt(phaseT, maxRadiusCm) {
  if (!Number.isFinite(phaseT) || !Number.isFinite(maxRadiusCm) || maxRadiusCm < 0) {
    return null;
  }
  const t = Math.min(1, Math.max(0, phaseT));
  const eased = 1 - (1 - t) ** 3;
  return maxRadiusCm * eased;
}
