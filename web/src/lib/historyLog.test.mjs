import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_STORAGE_KEY,
  loadHistoryEntries,
  saveHistoryEntries,
  upsertHistoryEntry,
  closeActiveEntries,
  filterHistoryEntries,
  computeHistorySummary,
  computeDailyBars,
  exportHistoryCsv,
} from './historyLog.js';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    dump: () => map,
  };
}

test('upsertHistoryEntry updates in place, sorts newest first, and persists', () => {
  const storage = makeMemoryStorage();
  let list = [];
  list = upsertHistoryEntry(list, {
    id: 'fill-1',
    type: 'fill',
    startMs: 1_000,
    active: true,
    startPct: 20,
    endPct: 35,
    deltaLiters: 50,
    rateLMin: 12.5,
  });
  list = upsertHistoryEntry(list, {
    id: 'off-1',
    type: 'offline',
    startMs: 5_000,
    active: true,
    reason: 'MQTT putus',
  });
  list = upsertHistoryEntry(list, {
    id: 'fill-1',
    type: 'fill',
    startMs: 1_000,
    endMs: 61_000,
    active: false,
    endPct: 80,
    deltaLiters: 180,
    rateLMin: 15,
  });
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'off-1');
  assert.equal(list[1].id, 'fill-1');
  assert.equal(list[1].durationSec, 60);
  assert.equal(list[1].deltaLiters, 180);
  assert.equal(saveHistoryEntries(storage, list), true);
  assert.ok(storage.dump().has(HISTORY_STORAGE_KEY));
  const reloaded = loadHistoryEntries(storage);
  assert.equal(reloaded.length, 2);
  assert.equal(reloaded[1].endPct, 80);
});

test('closeActiveEntries closes only matching active items with computed duration', () => {
  const list = [
    { id: 'off-1', type: 'offline', startMs: 10_000, active: true },
    { id: 'pump-1', type: 'pump', startMs: 10_000, active: true },
  ];
  const closed = closeActiveEntries(list, 'offline', 130_000, { reason: 'Pulih' });
  const off = closed.find((x) => x.id === 'off-1');
  const pump = closed.find((x) => x.id === 'pump-1');
  assert.equal(off.active, false);
  assert.equal(off.durationSec, 120);
  assert.equal(off.reason, 'Pulih');
  assert.equal(pump.active, true);
});

test('computeHistorySummary aggregates fills, drains, uptime, downtime, restarts, pump, and alerts', () => {
  const nowMs = new Date(2026, 11, 19, 12, 0, 0).getTime();
  const entries = [
    { id: 'f1', type: 'fill', startMs: nowMs - 600_000, endMs: nowMs - 300_000, durationSec: 300, deltaLiters: 120, rateLMin: 24, active: false },
    { id: 'f2', type: 'fill', startMs: nowMs - 1_200_000, endMs: nowMs - 1_020_000, durationSec: 180, deltaLiters: 60, rateLMin: 20, active: false },
    { id: 'd1', type: 'drain', startMs: nowMs - 900_000, endMs: nowMs - 600_000, durationSec: 300, deltaLiters: -45, active: false },
    { id: 'on1', type: 'online', startMs: nowMs - 480_000, endMs: null, durationSec: 0, source: 'MQTT/WiFi', active: true },
    { id: 'o1', type: 'offline', startMs: nowMs - 120_000, endMs: null, durationSec: 0, active: true },
    { id: 'r1', type: 'restart', startMs: nowMs - 2_000_000, endMs: nowMs - 2_000_000, durationSec: 0, reason: 'BROWNOUT', active: false },
    { id: 'p1', type: 'pump', startMs: nowMs - 600_000, endMs: nowMs - 300_000, durationSec: 300, mode: 'auto', active: false },
    { id: 'a1', type: 'alert', startMs: nowMs - 500_000, endMs: nowMs - 500_000, durationSec: 0, alertKind: 'luber', message: 'Luber', active: false },
  ];
  const s = computeHistorySummary(entries, { nowMs });
  assert.equal(s.fillCount, 2);
  assert.equal(s.totalFilledLiters, 180);
  assert.equal(s.avgFillDurationSec, 240);
  assert.equal(s.avgFillRateLMin, 22);
  assert.equal(s.drainCount, 1);
  assert.equal(s.totalUsedLiters, 45);
  assert.equal(s.onlineCount, 1);
  assert.equal(s.totalUptimeSec, 480);
  assert.equal(s.longestUptimeSec, 480);
  assert.equal(s.downtimeCount, 1);
  assert.equal(s.totalDowntimeSec, 120);
  assert.equal(s.longestDowntimeSec, 120);
  assert.equal(s.availabilityPct, 80);
  assert.equal(s.restartCount, 1);
  assert.equal(s.pumpCycles, 1);
  assert.equal(s.totalPumpOnSec, 300);
  assert.equal(s.alertCount, 1);
});

test('filterHistoryEntries, computeDailyBars, and exportHistoryCsv work cleanly', () => {
  const nowMs = new Date(2026, 11, 19, 12, 0, 0).getTime();
  const yesterdayMs = nowMs - 24 * 60 * 60 * 1000;
  const oldMs = nowMs - 10 * 24 * 60 * 60 * 1000;
  const entries = [
    { id: 'f1', type: 'fill', startMs: nowMs - 60_000, endMs: nowMs, durationSec: 60, deltaLiters: 40, rateLMin: 40, startPct: 30, endPct: 50, active: false },
    { id: 'on1', type: 'online', startMs: nowMs - 900_000, endMs: nowMs - 300_000, durationSec: 600, source: 'USB', reason: 'Terhubung', active: false },
    { id: 'o1', type: 'offline', startMs: yesterdayMs, endMs: yesterdayMs + 300_000, durationSec: 300, reason: 'Router mati', active: false },
    { id: 'd1', type: 'drain', startMs: oldMs, endMs: oldMs + 60_000, durationSec: 60, deltaLiters: -20, active: false },
  ];
  assert.equal(filterHistoryEntries(entries, { range: 'today', nowMs }).length, 2);
  assert.equal(filterHistoryEntries(entries, { range: '7d', nowMs }).length, 3);
  assert.equal(filterHistoryEntries(entries, { typeFilter: 'uptime', nowMs }).length, 1);
  assert.equal(filterHistoryEntries(entries, { typeFilter: 'downtime', nowMs }).length, 1);
  assert.equal(filterHistoryEntries(entries, { query: 'router', nowMs }).length, 1);

  const bars = computeDailyBars(entries, { days: 7, nowMs });
  assert.equal(bars.length, 7);
  assert.equal(bars[6].filledLiters, 40);
  assert.equal(bars[6].uptimeSec, 600);
  assert.equal(bars[5].downtimeSec, 300);

  const csv = exportHistoryCsv(entries);
  assert.ok(csv.includes('Waktu Mulai'));
  assert.ok(csv.includes('Pengisian'));
  assert.ok(csv.includes('Waktu Hidup / Online'));
  assert.ok(csv.includes('Router mati'));
});
