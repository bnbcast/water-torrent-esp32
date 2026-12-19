// Pure operational history recording, filtering, daily aggregation, and CSV
// export for the Histori tab (#/histori). Zero DOM/React dependencies.

export const HISTORY_STORAGE_KEY = 'toren-histori-v1';
export const MAX_HISTORY_ENTRIES = 300;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function localDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  const allowed = new Set(['fill', 'drain', 'online', 'offline', 'restart', 'pump', 'alert']);
  if (!allowed.has(raw.type)) return null;
  const startMs = isNum(raw.startMs) ? raw.startMs : null;
  if (startMs == null) return null;
  const endMs = isNum(raw.endMs) ? Math.max(startMs, raw.endMs) : null;
  const durationSec = isNum(raw.durationSec)
    ? Math.max(0, raw.durationSec)
    : endMs != null
      ? Math.max(0, (endMs - startMs) / 1000)
      : 0;
  return {
    ...raw,
    startMs,
    endMs,
    durationSec,
    active: raw.active === true,
  };
}

export function loadHistoryEntries(storage) {
  if (!storage || typeof storage.getItem !== 'function') return [];
  try {
    const raw = storage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeEntry)
      .filter(Boolean)
      .sort((a, b) => b.startMs - a.startMs)
      .slice(0, MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

export function saveHistoryEntries(storage, entries) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    const safe = Array.isArray(entries) ? entries.slice(0, MAX_HISTORY_ENTRIES) : [];
    storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(safe));
    return true;
  } catch {
    return false;
  }
}

export function upsertHistoryEntry(entries, entry) {
  const clean = sanitizeEntry(entry);
  if (!clean) return Array.isArray(entries) ? entries : [];
  const base = Array.isArray(entries) ? entries : [];
  const idx = base.findIndex((item) => item.id === clean.id);
  let next;
  if (idx >= 0) {
    next = base.slice();
    next[idx] = sanitizeEntry({ ...base[idx], ...clean }) ?? clean;
  } else {
    next = [clean, ...base];
  }
  return next.sort((a, b) => b.startMs - a.startMs).slice(0, MAX_HISTORY_ENTRIES);
}

export function closeActiveEntries(entries, type, endMs, patch = {}) {
  const base = Array.isArray(entries) ? entries : [];
  let changed = false;
  const next = base.map((item) => {
    if (item.type !== type || !item.active) return item;
    changed = true;
    const safeEnd = Math.max(item.startMs, isNum(endMs) ? endMs : item.startMs);
    const durationSec = Math.max(0, (safeEnd - item.startMs) / 1000);
    return sanitizeEntry({
      ...item,
      ...patch,
      endMs: safeEnd,
      durationSec,
      active: false,
    }) ?? item;
  });
  return changed ? next : base;
}

export function categoryOfType(type) {
  if (type === 'fill' || type === 'drain') return 'flow';
  if (type === 'online') return 'uptime';
  if (type === 'offline' || type === 'restart') return 'downtime';
  if (type === 'pump') return 'pump';
  if (type === 'alert') return 'alert';
  return 'other';
}

export function typeLabelId(type) {
  switch (type) {
    case 'fill':
      return 'Pengisian';
    case 'drain':
      return 'Pemakaian';
    case 'online':
      return 'Waktu Hidup / Online';
    case 'offline':
      return 'Waktu Mati / Offline';
    case 'restart':
      return 'Restart Alat';
    case 'pump':
      return 'Pompa Isi';
    case 'alert':
      return 'Peringatan';
    default:
      return 'Event';
  }
}

export function filterHistoryEntries(entries, { range = 'all', typeFilter = 'all', query = '', nowMs = Date.now() } = {}) {
  const base = Array.isArray(entries) ? entries : [];
  const todayStart = startOfLocalDay(nowMs);
  const sevenDayStart = todayStart - 6 * 24 * 60 * 60 * 1000;
  const needle = String(query || '').trim().toLowerCase();

  return base.filter((item) => {
    if (range === 'today' && item.startMs < todayStart) return false;
    if (range === '7d' && item.startMs < sevenDayStart) return false;
    if (typeFilter !== 'all' && categoryOfType(item.type) !== typeFilter) return false;
    if (needle) {
      const hay = [
        typeLabelId(item.type),
        item.reason || '',
        item.mode || '',
        item.source || '',
        item.message || '',
        item.alertKind || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function computeHistorySummary(entries, { nowMs = Date.now() } = {}) {
  const base = Array.isArray(entries) ? entries : [];
  let totalFilledLiters = 0;
  let fillCount = 0;
  let fillDurationSum = 0;
  let fillRateSum = 0;
  let fillRateCount = 0;
  let totalUsedLiters = 0;
  let drainCount = 0;
  let onlineCount = 0;
  let totalUptimeSec = 0;
  let longestUptimeSec = 0;
  let downtimeCount = 0;
  let totalDowntimeSec = 0;
  let longestDowntimeSec = 0;
  let restartCount = 0;
  let pumpCycles = 0;
  let totalPumpOnSec = 0;
  let alertCount = 0;

  for (const item of base) {
    const dur = item.active
      ? Math.max(0, (nowMs - item.startMs) / 1000)
      : isNum(item.durationSec)
        ? Math.max(0, item.durationSec)
        : 0;

    if (item.type === 'fill') {
      fillCount++;
      if (isNum(item.deltaLiters) && item.deltaLiters > 0) totalFilledLiters += item.deltaLiters;
      fillDurationSum += dur;
      if (isNum(item.rateLMin) && item.rateLMin > 0) {
        fillRateSum += item.rateLMin;
        fillRateCount++;
      }
    } else if (item.type === 'drain') {
      drainCount++;
      if (isNum(item.deltaLiters)) totalUsedLiters += Math.abs(item.deltaLiters);
    } else if (item.type === 'online') {
      onlineCount++;
      totalUptimeSec += dur;
      if (dur > longestUptimeSec) longestUptimeSec = dur;
    } else if (item.type === 'offline') {
      downtimeCount++;
      totalDowntimeSec += dur;
      if (dur > longestDowntimeSec) longestDowntimeSec = dur;
    } else if (item.type === 'restart') {
      restartCount++;
      if (dur > 0) {
        totalDowntimeSec += dur;
        if (dur > longestDowntimeSec) longestDowntimeSec = dur;
      }
    } else if (item.type === 'pump') {
      pumpCycles++;
      totalPumpOnSec += dur;
    } else if (item.type === 'alert') {
      alertCount++;
    }
  }

  const trackedTotalSec = totalUptimeSec + totalDowntimeSec;

  return {
    totalFilledLiters,
    fillCount,
    avgFillDurationSec: fillCount > 0 ? fillDurationSum / fillCount : null,
    avgFillRateLMin: fillRateCount > 0 ? fillRateSum / fillRateCount : null,
    totalUsedLiters,
    drainCount,
    onlineCount,
    totalUptimeSec,
    avgUptimeSec: onlineCount > 0 ? totalUptimeSec / onlineCount : null,
    longestUptimeSec,
    availabilityPct: trackedTotalSec > 0 ? (totalUptimeSec / trackedTotalSec) * 100 : null,
    downtimeCount,
    totalDowntimeSec,
    avgDowntimeSec: downtimeCount > 0 ? totalDowntimeSec / downtimeCount : null,
    longestDowntimeSec,
    restartCount,
    pumpCycles,
    totalPumpOnSec,
    alertCount,
  };
}

export function computeDailyBars(entries, { days = 7, nowMs = Date.now() } = {}) {
  const base = Array.isArray(entries) ? entries : [];
  const todayStart = startOfLocalDay(nowMs);
  const buckets = [];
  const byKey = new Map();
  const dayNames = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

  for (let i = days - 1; i >= 0; i--) {
    const ms = todayStart - i * 24 * 60 * 60 * 1000;
    const d = new Date(ms);
    const key = localDayKey(ms);
    const bucket = {
      key,
      label: i === 0 ? 'Hari ini' : `${dayNames[d.getDay()]} ${d.getDate()}`,
      filledLiters: 0,
      usedLiters: 0,
      uptimeSec: 0,
      downtimeSec: 0,
      fillCount: 0,
    };
    buckets.push(bucket);
    byKey.set(key, bucket);
  }

  for (const item of base) {
    const bucket = byKey.get(localDayKey(item.startMs));
    if (!bucket) continue;
    const dur = item.active
      ? Math.max(0, (nowMs - item.startMs) / 1000)
      : isNum(item.durationSec)
        ? Math.max(0, item.durationSec)
        : 0;
    if (item.type === 'fill') {
      bucket.fillCount++;
      if (isNum(item.deltaLiters) && item.deltaLiters > 0) bucket.filledLiters += item.deltaLiters;
    } else if (item.type === 'drain') {
      if (isNum(item.deltaLiters)) bucket.usedLiters += Math.abs(item.deltaLiters);
    } else if (item.type === 'online') {
      bucket.uptimeSec += dur;
    } else if (item.type === 'offline') {
      bucket.downtimeSec += dur;
    }
  }

  return buckets;
}

const csvCell = (val) => {
  const s = val == null ? '' : String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
};

export function exportHistoryCsv(entries) {
  const base = Array.isArray(entries) ? entries : [];
  const header = [
    'Waktu Mulai',
    'Waktu Selesai',
    'Durasi (dtk)',
    'Jenis',
    'Status',
    'Keterangan',
    'Volume (L)',
    'Debit (L/mnt)',
    'Level Awal (%)',
    'Level Akhir (%)',
  ];
  const rows = base.map((item) => {
    const detail =
      item.type === 'restart'
        ? item.reason || 'restart'
        : item.type === 'online'
          ? item.reason || item.source || 'terhubung'
          : item.type === 'offline'
            ? item.reason || item.source || 'terputus'
            : item.type === 'pump'
              ? `Mode ${item.mode || 'manual'}`
              : item.type === 'alert'
                ? item.message || item.alertKind || ''
                : '';
    return [
      new Date(item.startMs).toISOString(),
      item.endMs != null ? new Date(item.endMs).toISOString() : '',
      Math.round(item.durationSec ?? 0),
      typeLabelId(item.type),
      item.active ? 'Berlangsung' : 'Selesai',
      detail,
      isNum(item.deltaLiters) ? item.deltaLiters.toFixed(2) : '',
      isNum(item.rateLMin) ? item.rateLMin.toFixed(2) : '',
      isNum(item.startPct) ? item.startPct.toFixed(1) : '',
      isNum(item.endPct) ? item.endPct.toFixed(1) : '',
    ]
      .map(csvCell)
      .join(',');
  });
  return [header.join(','), ...rows].join('\n');
}
