// Pure math/geometry utilities for the 3D tank visualization.
// No DOM/React dependencies: safe to import from Node tests and the UI alike.
// Sensor range gates mirror the firmware (2..400 cm).

export const SENSOR_MIN_CM = 2;
export const SENSOR_MAX_CM = 400;

// HC-SR04 spec cone is 30° total ("measuring angle 15°" per side; Betaflight
// HCSR04_DETECTION_CONE = 30° full cone) => half-angle 15° from the beam axis.
// Measured practical half-angle can reach ~20-22.5° (sidelobes); 15° is the
// labelled spec cone, keep export name stable.
export const BEAM_HALF_ANGLE_DEG = 15;

// Warn when cone diameter exceeds this fraction of the tank diameter
// (wall-echo risk): cone Ø > WALL_ECHO_RATIO * tank Ø.
export const WALL_ECHO_RATIO = 0.7;

const BEAM_HALF_ANGLE_RAD = (BEAM_HALF_ANGLE_DEG * Math.PI) / 180;

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Fraction of the usable span filled, 0..1.
 * 0 = empty (distanceCm === emptyCm), 1 = full (distanceCm === fullCm).
 * Returns null for non-finite inputs or a non-positive span (emptyCm <= fullCm).
 */
export function levelFractionFromDistance(distanceCm, emptyCm, fullCm) {
  if (
    !Number.isFinite(distanceCm) ||
    !Number.isFinite(emptyCm) ||
    !Number.isFinite(fullCm)
  ) {
    return null;
  }
  const span = emptyCm - fullCm;
  if (span <= 0) return null;
  return clamp((emptyCm - distanceCm) / span, 0, 1);
}

/**
 * Distance from the sensor to the water surface, in cm.
 * Prefers a finite measured distanceCm; otherwise derives it by
 * interpolating levelPercent (clamped to 0..100) between sensorFullCm
 * (100%) and sensorEmptyCm (0%); otherwise null.
 */
export function waterDistanceCm(input) {
  const { levelPercent, distanceCm, sensorEmptyCm, sensorFullCm } = input ?? {};
  if (Number.isFinite(distanceCm)) return distanceCm;
  if (
    !Number.isFinite(levelPercent) ||
    !Number.isFinite(sensorEmptyCm) ||
    !Number.isFinite(sensorFullCm)
  ) {
    return null;
  }
  const span = sensorEmptyCm - sensorFullCm;
  if (span <= 0) return null;
  return sensorEmptyCm - (clamp(levelPercent, 0, 100) / 100) * span;
}

/** Cone radius at a given distance: d * tan(halfAngle). Null-safe. */
export function coneRadiusCm(distanceCm) {
  if (!Number.isFinite(distanceCm) || distanceCm < 0) return null;
  return distanceCm * Math.tan(BEAM_HALF_ANGLE_RAD);
}

/** Cone diameter / tank diameter (0..1+). Null-safe. */
export function coneDiameterRatio(distanceCm, tankDiameterCm) {
  if (!Number.isFinite(tankDiameterCm) || tankDiameterCm <= 0) return null;
  const radius = coneRadiusCm(distanceCm);
  if (radius === null) return null;
  return (2 * radius) / tankDiameterCm;
}

/** 'unknown' (null/NaN/non-finite) | 'blind' (<2) | 'ok' (2..400) | 'far' (>400) */
export function zoneForDistance(distanceCm) {
  if (!Number.isFinite(distanceCm)) return 'unknown';
  if (distanceCm < SENSOR_MIN_CM) return 'blind';
  if (distanceCm > SENSOR_MAX_CM) return 'far';
  return 'ok';
}

/**
 * Indonesian format: 1 decimal, comma decimal separator, e.g. 63.2 -> '63,2 cm'.
 * Null/non-finite -> '—'.
 */
export function formatCm(v) {
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(1).replace('.', ',')} cm`;
}

/**
 * Exponential approach for water-level animation: current + (target - current) * alpha.
 * Null handling: no finite target -> keep current (null if current is also
 * non-finite); no finite current -> snap to target (nothing to smooth from).
 * A non-finite alpha falls back to 0.12; a finite alpha is clamped to 0..1.
 */
export function smoothStep(current, target, alpha = 0.12) {
  if (!Number.isFinite(target)) {
    return Number.isFinite(current) ? current : null;
  }
  if (!Number.isFinite(current)) return target;
  const a = Number.isFinite(alpha) ? clamp(alpha, 0, 1) : 0.12;
  return current + (target - current) * a;
}
