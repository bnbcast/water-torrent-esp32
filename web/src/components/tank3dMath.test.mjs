// Unit tests for tank3dMath.js — plain node:test, no dependencies.
// Run: node --test src/components/tank3dMath.test.mjs   (from web/)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SENSOR_MIN_CM,
  SENSOR_MAX_CM,
  BEAM_HALF_ANGLE_DEG,
  WALL_ECHO_RATIO,
  clamp,
  levelFractionFromDistance,
  waterDistanceCm,
  coneRadiusCm,
  coneDiameterRatio,
  zoneForDistance,
  formatCm,
  smoothStep,
} from './tank3dMath.js';

const EMPTY = 120;
const FULL = 20;

test('constants mirror firmware gates', () => {
  assert.equal(SENSOR_MIN_CM, 2);
  assert.equal(SENSOR_MAX_CM, 400);
  assert.equal(BEAM_HALF_ANGLE_DEG, 15);
  assert.equal(WALL_ECHO_RATIO, 0.7);
});

test('levelFractionFromDistance anchors: empty distance -> 0, full distance -> 1', () => {
  assert.equal(levelFractionFromDistance(EMPTY, EMPTY, FULL), 0);
  assert.equal(levelFractionFromDistance(FULL, EMPTY, FULL), 1);
  assert.equal(levelFractionFromDistance(70, EMPTY, FULL), 0.5);
});

test('levelFractionFromDistance clamps outside the span and rejects invalid input', () => {
  assert.equal(levelFractionFromDistance(10, EMPTY, FULL), 1);
  assert.equal(levelFractionFromDistance(200, EMPTY, FULL), 0);
  assert.equal(levelFractionFromDistance(null, EMPTY, FULL), null);
  assert.equal(levelFractionFromDistance(NaN, EMPTY, FULL), null);
  assert.equal(levelFractionFromDistance(70, FULL, EMPTY), null); // reversed span
  assert.equal(levelFractionFromDistance(70, 20, 20), null); // zero span
});

test('waterDistanceCm prefers measured distance, else interpolates level', () => {
  assert.equal(waterDistanceCm({ distanceCm: 55, levelPercent: 10, sensorEmptyCm: EMPTY, sensorFullCm: FULL }), 55);
  assert.equal(waterDistanceCm({ levelPercent: 50, sensorEmptyCm: EMPTY, sensorFullCm: FULL }), 70);
  assert.equal(waterDistanceCm({ levelPercent: 0, sensorEmptyCm: EMPTY, sensorFullCm: FULL }), EMPTY);
  assert.equal(waterDistanceCm({ levelPercent: 100, sensorEmptyCm: EMPTY, sensorFullCm: FULL }), FULL);
  assert.equal(waterDistanceCm({ levelPercent: 150, sensorEmptyCm: EMPTY, sensorFullCm: FULL }), FULL); // clamped
  assert.equal(waterDistanceCm({}), null);
  assert.equal(waterDistanceCm(null), null);
});

test('round-trip: level -> distance -> fraction returns the level', () => {
  for (const pct of [0, 25, 50, 75, 100]) {
    const d = waterDistanceCm({ levelPercent: pct, sensorEmptyCm: EMPTY, sensorFullCm: FULL });
    assert.equal(levelFractionFromDistance(d, EMPTY, FULL), pct / 100);
  }
});

test('coneRadiusCm matches d * tan(half-angle) within epsilon', () => {
  const rad = (BEAM_HALF_ANGLE_DEG * Math.PI) / 180;
  for (const d of [10, 50, 100, 200, 400]) {
    assert.ok(Math.abs(coneRadiusCm(d) - d * Math.tan(rad)) < 1e-9, `d=${d}`);
  }
  assert.equal(coneRadiusCm(-1), null);
  assert.equal(coneRadiusCm(null), null);
  assert.equal(coneRadiusCm(0), 0);
});

test('coneDiameterRatio is monotonic growth and null-safe', () => {
  assert.ok(Math.abs(coneDiameterRatio(100, 100) - 0.5359) < 1e-3);
  assert.ok(coneDiameterRatio(200, 100) > coneDiameterRatio(100, 100));
  assert.ok(coneDiameterRatio(400, 100) > coneDiameterRatio(200, 100));
  assert.equal(coneDiameterRatio(100, 0), null);
  assert.equal(coneDiameterRatio(100, null), null);
  assert.equal(coneDiameterRatio(null, 100), null);
});

test('zoneForDistance boundaries on both sides of every threshold', () => {
  assert.equal(zoneForDistance(1.9), 'blind');
  assert.equal(zoneForDistance(2), 'ok');
  assert.equal(zoneForDistance(400), 'ok');
  assert.equal(zoneForDistance(400.1), 'far');
  assert.equal(zoneForDistance(null), 'unknown');
  assert.equal(zoneForDistance(NaN), 'unknown');
  assert.equal(zoneForDistance(undefined), 'unknown');
});

test('formatCm uses Indonesian comma decimal, em dash for missing', () => {
  assert.equal(formatCm(63.2), '63,2 cm');
  assert.equal(formatCm(0), '0,0 cm');
  assert.equal(formatCm(400), '400,0 cm');
  assert.equal(formatCm(null), '—');
  assert.equal(formatCm(NaN), '—');
});

test('smoothStep approaches target and handles nulls per documented choice', () => {
  assert.equal(smoothStep(0, 100, 0.12), 12);
  assert.equal(smoothStep(null, 50), 50);
  assert.equal(smoothStep(50, null), 50);
  assert.equal(smoothStep(null, null), null);
  assert.equal(smoothStep(0, 100, 5), 100); // alpha clamped to 1
  assert.equal(smoothStep(0, 100, -1), 0); // alpha clamped to 0
});

test('clamp bounds', () => {
  assert.equal(clamp(-5, 0, 100), 0);
  assert.equal(clamp(50, 0, 100), 50);
  assert.equal(clamp(150, 0, 100), 100);
});
