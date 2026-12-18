import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTAINER_PRESETS,
  computeSubBarLevels,
  computeWaterBreakdown,
  describeSensorTarget,
  estimateAutoCapacityLiters,
  formatDurationId,
} from './waterMath.js';

test('glass preset matches Arduino MAX_HEIGHT=8.5 cm + 2.3 cm offset math', () => {
  const glass = CONTAINER_PRESETS.find((p) => p.id === 'gelas');
  assert.ok(glass);
  assert.equal(glass.emptyCm, 10.8);
  assert.equal(glass.fullCm, 2.3);

  // Half-full glass: distance = 6.55 cm -> waterLevel = 8.5 - (6.55 - 2.3) = 4.25 cm (50%)
  const half = computeWaterBreakdown({
    sensorView: 'air',
    distanceCm: 6.55,
    sensorEmptyCm: 10.8,
    sensorFullCm: 2.3,
    tankCapacityLiters: 0.35,
  });
  assert.ok(Math.abs(half.filledCm - 4.25) < 1e-6);
  assert.ok(Math.abs(half.unfilledCm - 4.25) < 1e-6);
  assert.ok(Math.abs(half.filledPercent - 50) < 1e-6);
  assert.ok(Math.abs(half.unfilledPercent - 50) < 1e-6);
  assert.ok(Math.abs(half.filledLiters - 0.175) < 1e-6);
  assert.ok(Math.abs(half.unfilledLiters - 0.175) < 1e-6);
});

test('reference presets cover small glass to 4.100 L tanks with safe ultrasonic geometry', () => {
  const ids = CONTAINER_PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of CONTAINER_PRESETS) {
    assert.ok(p.emptyCm >= 4.5 && p.emptyCm <= 400, `${p.id} emptyCm`);
    assert.ok(p.fullCm >= 2 && p.fullCm <= 395, `${p.id} fullCm`);
    assert.ok(p.emptyCm > p.fullCm + 2, `${p.id} span`);
    assert.ok(p.liters > 0, `${p.id} liters`);
  }
  const torenLiters = CONTAINER_PRESETS.filter((p) => p.id.startsWith('toren-')).map((p) => p.liters);
  assert.deepEqual(torenLiters, [...torenLiters].sort((a, b) => a - b));
  for (const id of ['toren-2000', 'toren-3100', 'toren-4100']) {
    assert.ok(CONTAINER_PRESETS.some((p) => p.id === id), id);
  }
  const largest = CONTAINER_PRESETS.find((p) => p.id === 'toren-4100');
  assert.ok(largest.liters >= 4100);
  assert.ok(largest.emptyCm <= 400);
  // HC-SR04 half-angle 15 deg: cone diameter 2*d*tan(15 deg) must fit inside tank diameter.
  for (const p of CONTAINER_PRESETS.filter((x) => x.diameterCm)) {
    const coneCm = 2 * p.emptyCm * Math.tan((15 * Math.PI) / 180);
    assert.ok(coneCm < p.diameterCm, `${p.id} cone ${coneCm.toFixed(1)} vs diameter ${p.diameterCm}`);
  }
});

test('computeSubBarLevels matches 16x2 LCD 10x5 custom character bar', () => {
  assert.deepEqual(computeSubBarLevels(0, 10), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(computeSubBarLevels(100, 10), [5, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
  // 46% of 50 sub-units = 23 -> four full bars (4*5=20), 5th bar = 3 (60% cell), rest 0
  assert.deepEqual(computeSubBarLevels(46, 10), [5, 5, 5, 5, 3, 0, 0, 0, 0, 0]);
});

test('estimateAutoCapacityLiters scales realistically from bucket to 1500L toren', () => {
  const bucketL = estimateAutoCapacityLiters(34, 6);
  assert.ok(bucketL > 15 && bucketL < 24, `bucket=${bucketL}`);

  const toren1000L = estimateAutoCapacityLiters(125, 15);
  assert.ok(toren1000L > 850 && toren1000L < 1100, `toren1000=${toren1000L}`);
});

test('computeWaterBreakdown calculates filled, unfilled, and active filling delta + ETA automatically', () => {
  const res = computeWaterBreakdown({
    sensorView: 'air',
    distanceCm: 60,
    waterHeightCm: 60,
    remainingCm: 40,
    levelPercent: 60,
    sensorEmptyCm: 120,
    sensorFullCm: 20,
    flowState: 'mengisi',
    flowRateCmMin: 2.0,
    sessionActive: true,
    sessionType: 'mengisi',
    sessionDeltaCm: 12.5,
    sessionDeltaPct: 12.5,
    sessionStartPct: 47.5,
  });

  assert.equal(res.capacitySource, 'otomatis');
  assert.ok(res.capacityLiters > 750 && res.capacityLiters < 850);
  assert.ok(Math.abs(res.filledLiters + res.unfilledLiters - res.capacityLiters) < 1e-6);
  assert.equal(res.filledCm, 60);
  assert.equal(res.unfilledCm, 40);
  assert.equal(res.flow.state, 'mengisi');
  assert.equal(res.flow.deltaCm, 12.5);
  assert.ok(res.flow.deltaLiters > 90);
  // 40 cm remaining at 2.0 cm/min = 20 min = 1200 sec
  assert.equal(res.flow.etaSec, 1200);
  assert.equal(formatDurationId(res.flow.etaSec), '20 mnt');
});

test('describeSensorTarget distinguishes air, tembok, langit, objek-dekat, objek-lain, kabel-error', () => {
  assert.equal(describeSensorTarget({ sensorView: 'air', distanceCm: 70 }).kind, 'air');
  assert.equal(describeSensorTarget({ sensorView: 'air', distanceCm: 70 }).countingWater, true);

  const wall = describeSensorTarget({
    sensorView: 'tembok',
    measuredCm: 215.4,
    sensorEmptyCm: 120,
    sensorFullCm: 20,
  });
  assert.equal(wall.kind, 'tembok');
  assert.equal(wall.countingWater, false);
  assert.equal(wall.canForceWaterLock, false);

  const indoorWall = describeSensorTarget({
    sensorView: 'tembok',
    measuredCm: 75.0,
    sensorEmptyCm: 120,
    sensorFullCm: 20,
  });
  assert.equal(indoorWall.kind, 'tembok');
  assert.equal(indoorWall.canForceWaterLock, true);

  const sky = describeSensorTarget({ sensorView: 'langit', valid: false });
  assert.equal(sky.kind, 'langit');
  assert.equal(sky.countingWater, false);

  const hand = describeSensorTarget({ sensorView: 'objek-dekat', measuredCm: 8.2 });
  assert.equal(hand.kind, 'objek-dekat');
  assert.equal(hand.countingWater, false);

  const other = describeSensorTarget({ sensorView: 'objek-lain', measuredCm: 52.0 });
  assert.equal(other.kind, 'objek-lain');
  assert.equal(other.countingWater, false);

  const fault = describeSensorTarget({ sensorView: 'kabel-error', valid: false });
  assert.equal(fault.kind, 'kabel-error');
  assert.equal(fault.tone, 'red');

  // Non-water target keeps locked lastWaterPercent without counting wall as water
  const wallBreakdown = computeWaterBreakdown({
    sensorView: 'tembok',
    measuredCm: 210,
    distanceCm: null,
    levelPercent: null,
    lastWaterPercent: 62.5,
    sensorEmptyCm: 120,
    sensorFullCm: 20,
    tankCapacityLiters: 1000,
  });
  assert.equal(wallBreakdown.filledLiters, null);
  assert.equal(wallBreakdown.lastWaterPercent, 62.5);
  assert.equal(wallBreakdown.lastWaterLiters, 625);
});
