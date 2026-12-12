// Unit tests for benchMode.js — plain node:test, no dependencies.
// Run: node --test src/lib/benchMode.test.mjs   (from web/)
// Note: benchMode.js imports clampManualCm from ./ultrasonicTestMath.js,
// so that sibling module must exist for this test to run in-tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODE_LIVE,
  MODE_MANUAL,
  resolveBenchDistance,
  nextSweepCm,
  nextSweepIndex,
  createSweepState,
} from './benchMode.js';

const SETPOINTS = [10, 50, 100, 200];

test('mode constants', () => {
  assert.equal(MODE_LIVE, 'live');
  assert.equal(MODE_MANUAL, 'manual');
});

test('resolveBenchDistance: manual mode clamps manualCm to 10..400 and wins over live', () => {
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 100, distanceCm: 999 }), 100);
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 5, distanceCm: 999 }), 10);
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 500 }), 400);
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 10 }), 10);
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 400 }), 400);
  assert.equal(resolveBenchDistance({ mode: MODE_MANUAL, manualCm: 10.5 }), 10.5);
});

test('resolveBenchDistance: live mode passes finite distanceCm through, else null', () => {
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, manualCm: 100, distanceCm: 42 }), 42);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: 0 }), 0);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: NaN }), null);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: Infinity }), null);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: null }), null);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: undefined }), null);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE, distanceCm: '50' }), null);
  assert.equal(resolveBenchDistance({ mode: MODE_LIVE }), null);
});

test('resolveBenchDistance: unknown/missing mode and missing input fall back to live', () => {
  assert.equal(resolveBenchDistance({ mode: 'bogus', distanceCm: 33 }), 33);
  assert.equal(resolveBenchDistance({ mode: 'bogus', distanceCm: NaN }), null);
  assert.equal(resolveBenchDistance({}), null);
  assert.equal(resolveBenchDistance(null), null);
  assert.equal(resolveBenchDistance(undefined), null);
  assert.equal(resolveBenchDistance(), null);
});

test('nextSweepCm: first setpoint strictly greater than current, wrapping to first', () => {
  assert.equal(nextSweepCm(10, SETPOINTS), 50);
  assert.equal(nextSweepCm(49, SETPOINTS), 50);
  assert.equal(nextSweepCm(50, SETPOINTS), 100);
  assert.equal(nextSweepCm(5, SETPOINTS), 10);
  assert.equal(nextSweepCm(200, SETPOINTS), 10); // wrap
  assert.equal(nextSweepCm(999, SETPOINTS), 10); // wrap past the end
});

test('nextSweepCm: invalid current -> first; no valid setpoints -> null; non-finite entries ignored', () => {
  assert.equal(nextSweepCm(NaN, SETPOINTS), 10);
  assert.equal(nextSweepCm(null, SETPOINTS), 10);
  assert.equal(nextSweepCm(undefined, SETPOINTS), 10);
  assert.equal(nextSweepCm('50', SETPOINTS), 10);
  assert.equal(nextSweepCm(50, []), null);
  assert.equal(nextSweepCm(50, null), null);
  assert.equal(nextSweepCm(50, undefined), null);
  assert.equal(nextSweepCm(50, [NaN, Infinity]), null);
  assert.equal(nextSweepCm(50, [10, NaN, Infinity, 100]), 100);
  assert.equal(nextSweepCm(999, [NaN, 10, 50]), 10);
});

test('nextSweepIndex: cyclic successor with invalid-input fallback to 0', () => {
  assert.equal(nextSweepIndex(0, 4), 1);
  assert.equal(nextSweepIndex(2, 4), 3);
  assert.equal(nextSweepIndex(3, 4), 0); // wrap
  assert.equal(nextSweepIndex(0, 1), 0);
  assert.equal(nextSweepIndex(-1, 3), 0);
  assert.equal(nextSweepIndex(0, 0), 0);
  assert.equal(nextSweepIndex(0, -2), 0);
  assert.equal(nextSweepIndex(0, NaN), 0);
  assert.equal(nextSweepIndex(0, null), 0);
  assert.equal(nextSweepIndex(NaN, 4), 0);
  assert.equal(nextSweepIndex(null, 4), 0);
});

test('createSweepState: {index} at startCm position, else 0', () => {
  assert.deepEqual(createSweepState(), { index: 0 });
  assert.deepEqual(createSweepState(50), { index: 0 });
  assert.deepEqual(createSweepState(null), { index: 0 });
  assert.deepEqual(createSweepState(50, SETPOINTS), { index: 1 });
  assert.deepEqual(createSweepState(10, SETPOINTS), { index: 0 });
  assert.deepEqual(createSweepState(999, SETPOINTS), { index: 0 });
  assert.deepEqual(createSweepState(NaN, SETPOINTS), { index: 0 });
  assert.deepEqual(createSweepState(SETPOINTS, 50), { index: 1 }); // swapped order tolerated
  assert.deepEqual(createSweepState(SETPOINTS), { index: 0 });
});
