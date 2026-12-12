// Unit tests for ultrasonicTestMath.js — plain node:test, no dependencies.
// Run: node --test src/lib/ultrasonicTestMath.test.mjs   (from web/)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MANUAL_MIN_CM,
  MANUAL_MAX_CM,
  SWEEP_SETPOINTS,
  soundSpeedMs,
  echoTimeUs,
  clampManualCm,
  pulsePhase,
  ringRadiusAt,
} from './ultrasonicTestMath.js';

const approx = (actual, expected, eps = 1e-6) =>
  assert.ok(
    actual !== null && Math.abs(actual - expected) < eps,
    `expected ~${expected}, got ${actual}`,
  );

test('constants: manual range and sweep setpoints', () => {
  assert.equal(MANUAL_MIN_CM, 10);
  assert.equal(MANUAL_MAX_CM, 400);
  assert.deepEqual(SWEEP_SETPOINTS, [10, 50, 100, 200, 300, 400]);
});

test('soundSpeedMs: 331.3 + 0.606*T, fallback 343 m/s', () => {
  approx(soundSpeedMs(28), 348.268, 1e-9); // ≈348.3 m/s
  approx(soundSpeedMs(20), 343.42, 1e-9);
  approx(soundSpeedMs(0), 331.3, 1e-9);
  approx(soundSpeedMs(null), 348.268, 1e-9);
  approx(soundSpeedMs(undefined), 348.268, 1e-9);
  approx(soundSpeedMs(NaN), 348.268, 1e-9);
  approx(soundSpeedMs(Infinity), 348.268, 1e-9);
  approx(soundSpeedMs('28'), 348.268, 1e-9);
});

test('echoTimeUs: round-trip µs at firmware-default 28 °C and with temperature', () => {
  // Default (no tempC) mirrors firmware AIR_TEMP_CELSIUS=28 → 348.268 m/s:
  // 2 * 0.632 / 348.268 * 1e6 ≈ 3629 µs; 2 * 0.20 / 348.268 * 1e6 ≈ 1149 µs.
  approx(echoTimeUs(63.2), (2 * 0.632) / 348.268 * 1e6, 1e-9);
  approx(echoTimeUs(63.2), 3629, 1); // rounded anchor (±1 µs)
  approx(echoTimeUs(20), (2 * 0.2) / 348.268 * 1e6, 1e-9);
  approx(echoTimeUs(20), 1149, 1);
  // With a finite temperature the temperature-corrected speed is used.
  approx(echoTimeUs(63.2, 28), (2 * 0.632) / 348.268 * 1e6, 1e-9);
  assert.equal(echoTimeUs(0), 0);
});

test('echoTimeUs: null for invalid distance', () => {
  assert.equal(echoTimeUs(null), null);
  assert.equal(echoTimeUs(undefined), null);
  assert.equal(echoTimeUs(NaN), null);
  assert.equal(echoTimeUs(Infinity), null);
  assert.equal(echoTimeUs(-1), null);
  assert.equal(echoTimeUs('63.2'), null);
});

test('clampManualCm: clamps to 10..400 cm, null stays null', () => {
  assert.equal(clampManualCm(5), MANUAL_MIN_CM);
  assert.equal(clampManualCm(10), 10);
  assert.equal(clampManualCm(63.2), 63.2);
  assert.equal(clampManualCm(400), 400);
  assert.equal(clampManualCm(500), MANUAL_MAX_CM);
  assert.equal(clampManualCm(null), null);
  assert.equal(clampManualCm(undefined), null);
  assert.equal(clampManualCm(NaN), null);
  assert.equal(clampManualCm(Infinity), null);
});

test('pulsePhase: out leg, back leg, and idle outside the cycle', () => {
  // Default oneWayMs = 900, total cycle = 1800 ms.
  assert.deepEqual(pulsePhase(0), { dir: 'out', t: 0 });
  assert.deepEqual(pulsePhase(450), { dir: 'out', t: 0.25 });
  assert.deepEqual(pulsePhase(900), { dir: 'back', t: 0.5 });
  assert.deepEqual(pulsePhase(1350), { dir: 'back', t: 0.75 });
  assert.deepEqual(pulsePhase(1800), { dir: 'idle', t: 1 });
  assert.deepEqual(pulsePhase(5000), { dir: 'idle', t: 1 });
  assert.deepEqual(pulsePhase(-1), { dir: 'idle', t: 0 });
  assert.deepEqual(pulsePhase(null), { dir: 'idle', t: 0 });
  assert.deepEqual(pulsePhase(NaN), { dir: 'idle', t: 0 });
});

test('pulsePhase: custom oneWayMs and invalid-scale fallback to 900 ms', () => {
  assert.deepEqual(pulsePhase(500, 1000), { dir: 'out', t: 0.25 });
  assert.deepEqual(pulsePhase(1500, 1000), { dir: 'back', t: 0.75 });
  assert.deepEqual(pulsePhase(2000, 1000), { dir: 'idle', t: 1 });
  assert.deepEqual(pulsePhase(450, 0), { dir: 'out', t: 0.25 });
  assert.deepEqual(pulsePhase(450, null), { dir: 'out', t: 0.25 });
});

test('ringRadiusAt: easeOutCubic scale from 0 to maxRadiusCm', () => {
  assert.equal(ringRadiusAt(0, 400), 0);
  assert.equal(ringRadiusAt(1, 400), 400);
  approx(ringRadiusAt(0.5, 400), 400 * (1 - 0.5 ** 3), 1e-9); // 350
  // phaseT is clamped to 0..1.
  assert.equal(ringRadiusAt(-1, 400), 0);
  assert.equal(ringRadiusAt(2, 400), 400);
  assert.equal(ringRadiusAt(0.5, 0), 0);
  // Monotonic growth.
  assert.ok(ringRadiusAt(0.75, 400) > ringRadiusAt(0.25, 400));
  // Null-safe.
  assert.equal(ringRadiusAt(null, 400), null);
  assert.equal(ringRadiusAt(0.5, null), null);
  assert.equal(ringRadiusAt(NaN, 400), null);
  assert.equal(ringRadiusAt(0.5, -1), null);
});

test('never throws on junk input', () => {
  const junk = [null, undefined, NaN, Infinity, -Infinity, 'x', {}, [], Symbol('s')];
  for (const v of junk) {
    assert.doesNotThrow(() => soundSpeedMs(v));
    assert.doesNotThrow(() => echoTimeUs(v, v));
    assert.doesNotThrow(() => clampManualCm(v));
    assert.doesNotThrow(() => pulsePhase(v, v));
    assert.doesNotThrow(() => ringRadiusAt(v, v));
    assert.doesNotThrow(() => ringRadiusAt());
    assert.doesNotThrow(() => pulsePhase());
    assert.doesNotThrow(() => echoTimeUs());
  }
});
