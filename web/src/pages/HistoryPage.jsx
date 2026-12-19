import { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDailyBars,
  computeHistorySummary,
  exportHistoryCsv,
  filterHistoryEntries,
  typeLabelId,
} from '../lib/historyLog.js';
import { formatDurationId } from '../lib/waterMath.js';
import './threePages.css';
import './historyPage.css';

const fmtVol = (v) => {
  if (v == null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  return abs < 1 ? `${Math.round(abs * 1000)} ml` : `${abs.toFixed(abs < 10 ? 1 : 0)} L`;
};

const fmtTime = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const fmtDateTime = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const dateStr = d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
  return `${dateStr} · ${fmtTime(ms)}`;
};

function DailyActivityChart({ bars }) {
  const maxVal = Math.max(
    1,
    ...bars.map((b) => Math.max(b.filledLiters || 0, b.usedLiters || 0)),
  );
  const hasAny = bars.some((b) => b.filledLiters > 0 || b.usedLiters > 0 || b.uptimeSec > 0 || b.downtimeSec > 0);
  const W = 680;
  const H = 170;
  const padL = 46;
  const padR = 14;
  const padT = 18;
  const padB = 30;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const slotW = innerW / Math.max(1, bars.length);

  if (!hasAny) {
    return (
      <div className="hist-chart-empty">
        Belum ada aktivitas pengisian, pemakaian, waktu hidup, atau waktu mati dalam 7 hari terakhir. Grafik akan terisi otomatis saat alat terhubung.
      </div>
    );
  }

  return (
    <div className="hist-chart-wrap">
      <svg className="hist-chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Grafik pengisian dan pemakaian 7 hari terakhir">
        {[0, 0.5, 1].map((f) => {
          const y = padT + innerH * (1 - f);
          const v = maxVal * f;
          return (
            <g key={f} className="hist-grid-line">
              <line x1={padL} y1={y} x2={W - padR} y2={y} strokeDasharray={f === 0 ? undefined : '3 4'} />
              <text x={padL - 8} y={y + 3.5} textAnchor="end">
                {v === 0 ? '0' : v < 10 ? v.toFixed(1) : Math.round(v)} L
              </text>
            </g>
          );
        })}

        {bars.map((b, i) => {
          const cx = padL + slotW * i + slotW / 2;
          const barW = Math.min(20, Math.max(8, slotW * 0.24));
          const fillH = Math.max(b.filledLiters > 0 ? 3 : 0, (b.filledLiters / maxVal) * innerH);
          const useH = Math.max(b.usedLiters > 0 ? 3 : 0, (b.usedLiters / maxVal) * innerH);
          const hasOn = b.uptimeSec > 0;
          const hasOff = b.downtimeSec > 0;
          return (
            <g key={b.key}>
              <rect
                x={cx - barW - 2}
                y={padT + innerH - fillH}
                width={barW}
                height={fillH}
                rx="4"
                className="hist-bar-fill"
              >
                <title>{`${b.label}: Diisi ${fmtVol(b.filledLiters)} (${b.fillCount} sesi)`}</title>
              </rect>
              <rect
                x={cx + 2}
                y={padT + innerH - useH}
                width={barW}
                height={useH}
                rx="4"
                className="hist-bar-use"
              >
                <title>{`${b.label}: Dipakai ${fmtVol(b.usedLiters)}`}</title>
              </rect>
              {hasOn && (
                <circle cx={hasOff ? cx - 6 : cx} cy={padT - 8} r="3.5" className="hist-bar-on-dot">
                  <title>{`${b.label}: Waktu hidup ${formatDurationId(b.uptimeSec)}`}</title>
                </circle>
              )}
              {hasOff && (
                <circle cx={hasOn ? cx + 6 : cx} cy={padT - 8} r="3.5" className="hist-bar-off-dot">
                  <title>{`${b.label}: Waktu mati ${formatDurationId(b.downtimeSec)}`}</title>
                </circle>
              )}
              <text x={cx} y={H - 10} textAnchor="middle" className="hist-x-label">
                {b.label}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="hist-chart-legend" aria-hidden="true">
        <span><i className="hist-dot is-fill" />Diisi (L)</span>
        <span><i className="hist-dot is-use" />Dipakai (L)</span>
        <span><i className="hist-dot is-on" />Ada waktu hidup</span>
        <span><i className="hist-dot is-off" />Ada waktu mati</span>
      </div>
    </div>
  );
}

function entryDescription(item) {
  if (item.type === 'fill') {
    const parts = [];
    if (item.startPct != null && item.endPct != null) {
      parts.push(`Level ${item.startPct.toFixed(0)}% → ${item.endPct.toFixed(0)}%`);
    }
    if (item.deltaLiters != null) parts.push(`+${fmtVol(Math.abs(item.deltaLiters))}`);
    if (item.rateLMin != null && item.rateLMin > 0) parts.push(`debit ${fmtVol(item.rateLMin)}/mnt`);
    return parts.join(' · ') || 'Kenaikan permukaan air terdeteksi';
  }
  if (item.type === 'drain') {
    const parts = [];
    if (item.startPct != null && item.endPct != null) {
      parts.push(`Level ${item.startPct.toFixed(0)}% → ${item.endPct.toFixed(0)}%`);
    }
    if (item.deltaLiters != null) parts.push(`-${fmtVol(Math.abs(item.deltaLiters))}`);
    if (item.rateLMin != null && Math.abs(item.rateLMin) > 0) parts.push(`laju ${fmtVol(Math.abs(item.rateLMin))}/mnt`);
    return parts.join(' · ') || 'Penurunan permukaan air terdeteksi';
  }
  if (item.type === 'online') {
    const parts = [];
    if (item.source) parts.push(`Via ${item.source}`);
    parts.push(item.active ? 'Terhubung & berjalan normal' : (item.reason || 'Sesi online selesai'));
    if (item.endUptimeMs != null && item.endUptimeMs > 0) {
      parts.push(`Uptime ESP32 ${formatDurationId(item.endUptimeMs / 1000)}`);
    }
    if (item.rssi != null) parts.push(`WiFi ${Math.round(item.rssi)} dBm`);
    return parts.join(' · ');
  }
  if (item.type === 'offline') {
    const reason = item.reason || item.source || 'Koneksi ke ESP32 terputus';
    const parts = [item.active ? `${reason} · masih offline` : reason];
    if (item.rssi != null) parts.push(`RSSI terakhir ${Math.round(item.rssi)} dBm`);
    if (item.failRatePct != null) parts.push(`Gagal sampel ${Math.round(item.failRatePct)}%`);
    return parts.join(' · ');
  }
  if (item.type === 'restart') {
    const parts = [];
    if (item.reason) parts.push(`Penyebab: ${item.reason}`);
    if (item.bootCount != null) parts.push(`Boot #${item.bootCount}`);
    if (item.prevUptimeMs != null && item.prevUptimeMs > 0) {
      parts.push(`Uptime sebelumnya ${formatDurationId(item.prevUptimeMs / 1000)}`);
    }
    return parts.join(' · ') || 'Perangkat restart / menyala ulang';
  }
  if (item.type === 'pump') {
    const parts = [`Mode ${item.mode === 'auto' ? 'Auto' : 'Manual'}`];
    if (item.startPct != null && item.endPct != null) {
      parts.push(`Level ${item.startPct.toFixed(0)}% → ${item.endPct.toFixed(0)}%`);
    } else if (item.startPct != null) {
      parts.push(`Mulai di ${item.startPct.toFixed(0)}%`);
    }
    return parts.join(' · ');
  }
  if (item.type === 'alert') {
    const parts = [];
    if (item.message) parts.push(item.message);
    if (item.levelPct != null) parts.push(`saat level ${item.levelPct.toFixed(0)}%`);
    return parts.join(' · ') || `Peringatan ${item.alertKind || ''}`.trim();
  }
  return '';
}

function entryMetric(item, nowMs) {
  const dur = item.active
    ? Math.max(0, (nowMs - item.startMs) / 1000)
    : item.durationSec ?? 0;

  if (item.type === 'fill' && item.deltaLiters != null) {
    return { primary: `+${fmtVol(Math.abs(item.deltaLiters))}`, secondary: formatDurationId(dur), tone: 'is-fill' };
  }
  if (item.type === 'drain' && item.deltaLiters != null) {
    return { primary: `-${fmtVol(Math.abs(item.deltaLiters))}`, secondary: formatDurationId(dur), tone: 'is-use' };
  }
  if (item.type === 'online') {
    return { primary: formatDurationId(dur), secondary: item.active ? 'Online' : 'Selesai', tone: 'is-on' };
  }
  if (item.type === 'offline') {
    return { primary: formatDurationId(dur), secondary: item.active ? 'Sedang mati' : 'Pulih', tone: 'is-off' };
  }
  if (item.type === 'restart') {
    return { primary: item.reason || 'Boot', secondary: item.bootCount != null ? `#${item.bootCount}` : 'Restart', tone: 'is-off' };
  }
  if (item.type === 'pump') {
    return { primary: formatDurationId(dur), secondary: item.active ? 'Menyala' : 'Selesai', tone: 'is-pump' };
  }
  return { primary: item.alertKind || 'Alert', secondary: 'Peringatan', tone: 'is-alert' };
}

export default function HistoryPage({
  entries = [],
  onClearHistory,
  onBack,
  envLabel,
  envOffline = false,
  deviceOffline = true,
  deviceUptimeMs = null,
  deviceBootCount = null,
  cloudUser = null,
  cloudSyncing = false,
  cloudEnabled = false,
  onCloudSignIn,
  onCloudSignOut,
  clockNowMs,
}) {
  const headingRef = useRef(null);
  const [range, setRange] = useState('7d');
  const [typeFilter, setTypeFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const nowMs = clockNowMs ?? Date.now();

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!confirmClear) return undefined;
    const t = setTimeout(() => setConfirmClear(false), 4000);
    return () => clearTimeout(t);
  }, [confirmClear]);

  const rangedEntries = useMemo(
    () => filterHistoryEntries(entries, { range, typeFilter: 'all', query: '', nowMs }),
    [entries, range, nowMs],
  );

  const visibleEntries = useMemo(
    () => filterHistoryEntries(entries, { range, typeFilter, query, nowMs }),
    [entries, range, typeFilter, query, nowMs],
  );

  const summary = useMemo(
    () => computeHistorySummary(rangedEntries, { nowMs }),
    [rangedEntries, nowMs],
  );

  const dailyBars = useMemo(
    () => computeDailyBars(entries, { days: 7, nowMs }),
    [entries, nowMs],
  );

  const handleExportCsv = () => {
    if (!visibleEntries.length) return;
    const csv = exportHistoryCsv(visibleEntries);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `toren-histori-${range}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleClearClick = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    onClearHistory?.();
  };

  return (
    <main className="tp-page hist-page">
      <header className="tp-header hist-header">
        <button type="button" className="pill-btn tp-back" aria-label="Kembali ke Dashboard" onClick={onBack}>
          <span aria-hidden="true">←</span> <span className="tp-back-label">Dashboard</span>
        </button>
        <h1 ref={headingRef} tabIndex={-1} className="tp-title">
          Histori
        </h1>
        {envLabel ? (
          <span className={`env-badge${envLabel === 'PROD' ? ' prod' : ''}${envOffline ? ' is-offline' : ''}`}>
            {envLabel}
          </span>
        ) : null}
        <div className="hist-header-actions">
          <div className="segmented unit-seg" role="tablist" aria-label="Rentang waktu histori">
            {[
              ['today', 'Hari ini'],
              ['7d', '7 hari'],
              ['all', 'Semua'],
            ].map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={range === val}
                className={range === val ? 'selected' : ''}
                onClick={() => setRange(val)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            hidden={!cloudEnabled}
            className={`pill-btn small${cloudUser ? ' is-cloud-on' : ''}`}
            onClick={cloudUser ? onCloudSignOut : onCloudSignIn}
            disabled={cloudSyncing}
            title={
              cloudUser
                ? `Tersinkron ke Firebase (${cloudUser.email || 'akun Google'}). Klik untuk keluar.`
                : 'Masuk Google untuk sinkronisasi riwayat & pengaturan ke Firebase Firestore'
            }
          >
            {cloudSyncing ? 'Menyinkron…' : cloudUser ? 'Cloud Aktif' : 'Simpan Cloud'}
          </button>
          <button
            type="button"
            className="pill-btn small"
            onClick={handleExportCsv}
            disabled={visibleEntries.length === 0}
          >
            CSV
          </button>
          <button
            type="button"
            className={`pill-btn small${confirmClear ? ' danger' : ''}`}
            onClick={handleClearClick}
            disabled={entries.length === 0}
          >
            {confirmClear ? 'Yakin hapus?' : 'Hapus'}
          </button>
        </div>
      </header>

      <section className="hist-kpi-grid" aria-label="Ringkasan statistik histori">
        <div className="card hist-kpi">
          <span className="hist-kpi-label">Pengisian Air</span>
          <span className="hist-kpi-value is-fill">
            {summary.fillCount > 0 ? fmtVol(summary.totalFilledLiters) : '—'}
          </span>
          <span className="hist-kpi-sub">
            {summary.fillCount} sesi
            {summary.avgFillRateLMin != null ? ` · rata² ${fmtVol(summary.avgFillRateLMin)}/mnt` : ''}
            {summary.avgFillDurationSec != null ? ` · ${formatDurationId(summary.avgFillDurationSec)}` : ''}
          </span>
        </div>

        <div className="card hist-kpi">
          <span className="hist-kpi-label">Pemakaian Air</span>
          <span className="hist-kpi-value is-use">
            {summary.drainCount > 0 ? fmtVol(summary.totalUsedLiters) : '—'}
          </span>
          <span className="hist-kpi-sub">
            {summary.drainCount} sesi turun
            {summary.totalFilledLiters > 0 || summary.totalUsedLiters > 0
              ? ` · selisih ${summary.totalFilledLiters - summary.totalUsedLiters >= 0 ? '+' : '-'}${fmtVol(Math.abs(summary.totalFilledLiters - summary.totalUsedLiters))}`
              : ''}
          </span>
        </div>

        <div className="card hist-kpi">
          <span className="hist-kpi-label">Waktu Hidup / Online</span>
          <span className="hist-kpi-value is-on">
            {summary.onlineCount > 0 || summary.totalUptimeSec > 0
              ? formatDurationId(summary.totalUptimeSec)
              : deviceUptimeMs != null && deviceUptimeMs > 0
                ? formatDurationId(deviceUptimeMs / 1000)
                : '—'}
          </span>
          <span className="hist-kpi-sub">
            {deviceUptimeMs != null && deviceUptimeMs > 0
              ? `ESP32 ${formatDurationId(deviceUptimeMs / 1000)}${deviceBootCount != null ? ` · boot #${deviceBootCount}` : ''}`
              : `${summary.onlineCount} sesi online`}
            {summary.availabilityPct != null ? ` · ${summary.availabilityPct.toFixed(1)}% aktif` : ''}
            {summary.longestUptimeSec > 0 && summary.onlineCount > 1 ? ` · maks ${formatDurationId(summary.longestUptimeSec)}` : ''}
          </span>
        </div>

        <div className="card hist-kpi">
          <span className="hist-kpi-label">Waktu Mati / Offline</span>
          <span className="hist-kpi-value is-off">
            {summary.downtimeCount > 0 || summary.totalDowntimeSec > 0
              ? formatDurationId(summary.totalDowntimeSec)
              : '—'}
          </span>
          <span className="hist-kpi-sub">
            {summary.downtimeCount}× putus · {summary.restartCount}× restart
            {summary.longestDowntimeSec > 0 ? ` · maks ${formatDurationId(summary.longestDowntimeSec)}` : ''}
          </span>
        </div>

        <div className="card hist-kpi">
          <span className="hist-kpi-label">Pompa &amp; Peringatan</span>
          <span className="hist-kpi-value is-pump">
            {summary.pumpCycles > 0 ? formatDurationId(summary.totalPumpOnSec) : '—'}
          </span>
          <span className="hist-kpi-sub">
            {summary.pumpCycles} siklus pompa ON · {summary.alertCount} peringatan
          </span>
        </div>
      </section>

      <section className="card hist-chart-card" aria-label="Grafik aktivitas 7 hari">
        <div className="hist-section-head">
          <div>
            <h2>Aktivitas 7 Hari Terakhir</h2>
            <p className="hist-section-sub">Volume pengisian, pemakaian, serta penanda hari perangkat hidup (online) atau mati (offline).</p>
          </div>
          <span className="hist-live-tag">
            <span className={`hist-live-dot${deviceOffline ? ' is-off' : ''}`} aria-hidden="true" />
            {deviceOffline ? 'Offline · dicatat otomatis' : 'Online · merekam langsung'}
          </span>
        </div>
        <DailyActivityChart bars={dailyBars} />
      </section>

      <section className="card hist-list-card" aria-label="Daftar riwayat operasional">
        <div className="hist-toolbar">
          <div className="hist-filter-chips" role="tablist" aria-label="Filter jenis histori">
            {[
              ['all', 'Semua', rangedEntries.length],
              ['flow', 'Pengisian & Pakai', rangedEntries.filter((x) => x.type === 'fill' || x.type === 'drain').length],
              ['uptime', 'Waktu Hidup', rangedEntries.filter((x) => x.type === 'online').length],
              ['downtime', 'Waktu Mati', rangedEntries.filter((x) => x.type === 'offline' || x.type === 'restart').length],
              ['pump', 'Pompa', rangedEntries.filter((x) => x.type === 'pump').length],
              ['alert', 'Peringatan', rangedEntries.filter((x) => x.type === 'alert').length],
            ].map(([val, label, count]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={typeFilter === val}
                className={`hist-chip${typeFilter === val ? ' is-active' : ''}`}
                onClick={() => setTypeFilter(val)}
              >
                <span>{label}</span>
                <span className="hist-chip-count">{count}</span>
              </button>
            ))}
          </div>
          <input
            type="search"
            className="hist-search"
            placeholder="Cari penyebab, mode, peringatan…"
            aria-label="Cari riwayat"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {visibleEntries.length === 0 ? (
          <div className="hist-empty">
            <strong>Belum ada riwayat pada filter ini.</strong>
            <p>
              Dashboard menyimpan otomatis sesi <b>pengisian/pemakaian air</b>, <b>waktu hidup/online</b>,{' '}
              <b>waktu mati/offline</b>, <b>restart ESP32</b>, <b>siklus pompa ON/OFF</b>, dan <b>peringatan</b> ke penyimpanan browser selama terhubung ke alat lewat USB atau MQTT.
            </p>
          </div>
        ) : (
          <ul className="hist-list">
            {visibleEntries.map((item) => {
              const metric = entryMetric(item, nowMs);
              return (
                <li key={item.id} className={`hist-item is-${item.type}`}>
                  <div className={`hist-badge is-${item.type}`} aria-hidden="true">
                    {item.type === 'fill' ? '↑' : item.type === 'drain' ? '↓' : item.type === 'online' ? '✓' : item.type === 'offline' ? '!' : item.type === 'restart' ? '↻' : item.type === 'pump' ? 'P' : '▲'}
                  </div>
                  <div className="hist-item-body">
                    <div className="hist-item-top">
                      <span className="hist-item-title">{typeLabelId(item.type)}</span>
                      {item.active && (
                        <span className="hist-active-tag">
                          <span className="hist-active-dot" aria-hidden="true" />
                          Berlangsung
                        </span>
                      )}
                      <span className="hist-item-time">
                        {fmtDateTime(item.startMs)}
                        {item.endMs != null && item.endMs > item.startMs ? ` → ${fmtTime(item.endMs)}` : ''}
                      </span>
                    </div>
                    <div className="hist-item-desc">{entryDescription(item)}</div>
                  </div>
                  <div className="hist-item-metric">
                    <span className={`hist-metric-primary ${metric.tone}`}>{metric.primary}</span>
                    <span className="hist-metric-sub">{metric.secondary}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}
