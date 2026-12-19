import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import mqtt from 'mqtt';
import { useHashView } from './hooks/useHashView.js';
import { VIEW_DASHBOARD, VIEW_HISTORY, VIEW_LOG, VIEW_TANK3D, VIEW_ULTRASONIC, isPageView } from './lib/viewRouter.js';
import NoWebGLCard from './components/NoWebGLCard.jsx';
import {
  CONTAINER_PRESETS,
  TB_TANK_DATASHEET,
  computeSizeErrorProfile,
  computeWaterBreakdown,
  formatDurationId,
} from './lib/waterMath.js';
import {
  closeActiveEntries,
  loadHistoryEntries,
  saveHistoryEntries,
  upsertHistoryEntry,
} from './lib/historyLog.js';
import { isFirebaseConfigured, signInWithGoogle, signOutUser, subscribeAuth } from './firebase.js';
import {
  clearHistoryInCloud,
  loadDeviceSettingsFromCloud,
  loadHistoryFromCloud,
  mergeHistoryLists,
  saveDeviceSettingsToCloud,
  upsertHistoryEntryToCloud,
} from './lib/cloudSync.js';
// LogPanel kini hanya dipakai halaman khusus #/log.

// Dev (Vite dev server / localhost): data REAL bila VITE_MQTT_WS_URL diisi
// (.env.local) + log/perintah USB lewat bridge lokal; tanpa keduanya OFFLINE.
// Prod (GitHub Pages / APK): MQTT dari GitHub vars, tanpa bridge USB.
const IS_DEV_SERVER = import.meta.env.DEV;
const APP_ENV_LABEL = import.meta.env.MODE === 'production' ? 'PROD' : 'DEV';
const MQTT_WS_URL = (import.meta.env.VITE_MQTT_WS_URL || '').trim();
const USB_BRIDGE_URL = 'ws://127.0.0.1:8787';
const MQTT_TOPIC = import.meta.env.VITE_MQTT_TOPIC || 'toren/level';
const MQTT_USERNAME = import.meta.env.VITE_MQTT_USERNAME || '';
const MQTT_PASSWORD = import.meta.env.VITE_MQTT_PASSWORD || '';
// Firmware publishes leveled serial logs to "<prefix>/log" (e.g. toren/level -> toren/log).
// Samakan dengan firmware mqttPrefixTopic: strip setelah '/' terakhir bila
// posisi >0, selain itu topik utuh jadi prefix (topik tanpa slash tetap masuk akal).
const deriveTopic = (leaf) => {
  const slash = MQTT_TOPIC.lastIndexOf('/');
  return (slash > 0 ? MQTT_TOPIC.slice(0, slash) : MQTT_TOPIC) + '/' + leaf;
};
const MQTT_LOG_TOPIC = deriveTopic('log');
const MQTT_CMD_TOPIC = deriveTopic('cmd');
const MQTT_STATUS_TOPIC = deriveTopic('status');
const GITHUB_OWNER = (import.meta.env.VITE_GITHUB_OWNER || '').trim();
const GITHUB_REPO = (import.meta.env.VITE_GITHUB_REPO || '').trim();
// UI gate for the OTA action only — this secret is visible in the JS bundle by
// design of the request; real protection must come from broker ACL/GitHub.
const OTA_PASSWORD = 'superadmin1';
// Direct .apk (bukan ZIP artifact Actions): asset GitHub Release bergulir latest-apk.
const APK_DOWNLOAD_URL =
  'https://github.com/bnbcast/water-torrent-esp32/releases/download/latest-apk/toren-level.apk';
// Web Serial (Chrome/Edge): hubungkan dashboard localhost langsung ke USB ESP32.
const USB_SUPPORTED = typeof navigator !== 'undefined' && 'serial' in navigator;

// Mirrors the calibration defaults in src/main.cpp (120/20 fallback kalibrasi).
// (Mode simulasi dihapus: hanya USB asli dan MQTT nyata; selain itu Offline.)

// localStorage aman untuk WebView terkunci (SecurityError di konteks tertentu).
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* abaikan */ } };

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function parsePayload(text) {
  try {
    const data = JSON.parse(text);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const level =
      data.levelPercent ?? data.level_percent ?? data.level ?? data.percent;
    const hasLevel = Number.isFinite(level);
    // Firmware also publishes valid:false OR non-water target payloads (levelPercent:null
    // while measuredCm / sensorView reports tembok, langit, objek-dekat, objek-lain).
    if (
      !hasLevel &&
      data.valid !== false &&
      !Number.isFinite(data.measuredCm) &&
      typeof data.sensorView !== 'string'
    ) {
      return null;
    }
    return {
      levelPercent: hasLevel ? clamp(level, 0, 100) : null,
      remainingPercent: num(data.remainingPercent),
      distanceCm: num(data.distanceCm),
      measuredCm: num(data.measuredCm),
      candidateDistanceCm:
        num(data.candidateDistanceCm),
      waterHeightCm:
        num(data.waterHeightCm),
      remainingCm: num(data.remainingCm),
      volumeLiter:
        num(data.volumeLiter),
      remainingLiter: num(data.remainingLiter),
      effectiveCapacityLiters: num(data.effectiveCapacityLiters),
      capacitySource: typeof data.capacitySource === 'string' ? data.capacitySource : null,
      lastWaterPercent: num(data.lastWaterPercent),
      lastWaterLiter: num(data.lastWaterLiter),
      flowState: typeof data.flowState === 'string' ? data.flowState : null,
      flowRateCmMin: num(data.flowRateCmMin),
      flowRateLMin: num(data.flowRateLMin),
      sessionType: typeof data.sessionType === 'string' ? data.sessionType : null,
      sessionActive: data.sessionActive === true,
      sessionDeltaCm: num(data.sessionDeltaCm),
      sessionDeltaLiter: num(data.sessionDeltaLiter),
      sessionDeltaPct: num(data.sessionDeltaPct),
      sessionStartPct: num(data.sessionStartPct),
      sessionDurationSec: num(data.sessionDurationSec),
      etaSec: num(data.etaSec),
      todayFilledLiter: num(data.todayFilledLiter),
      todayUsedLiter: num(data.todayUsedLiter),
      alertState: typeof data.alertState === 'string' ? data.alertState : 'normal',
      autoCal: data.autoCal === true,
      sensorEmptyCm:
        num(data.sensorEmptyCm),
      sensorFullCm:
        num(data.sensorFullCm),
      valid: data.valid !== false,
      stale: data.stale === true,
      quality: typeof data.quality === 'string' ? data.quality : null,
      qualityScore: num(data.qualityScore),
      spreadCm: num(data.spreadCm),
      firmwareVersion:
        typeof data.firmwareVersion === 'string' ? data.firmwareVersion : null,
      levelState: typeof data.levelState === 'string' ? data.levelState : null,
      sensorHealth:
        typeof data.sensorHealth === 'string' ? data.sensorHealth : null,
      sensorView: typeof data.sensorView === 'string' ? data.sensorView : null,
      probeCm: num(data.probeCm),
      relay1: data.relay1 === true,
      relay1Mode: typeof data.relay1Mode === 'string' ? data.relay1Mode : null,
      relay2: data.relay2 === true,
      relay2Mode: typeof data.relay2Mode === 'string' ? data.relay2Mode : null,
      relayLowPct: num(data.relayLowPct),
      relayHighPct: num(data.relayHighPct),
      tankCapacityLiters:
        num(data.tankCapacityLiters),
      vinMv: num(data.vinMv),
      vbatMv: num(data.vbatMv),
      chipTempC: num(data.chipTempC),
      tempC: num(data.tempC),
      bootCount: num(data.bootCount),
      brownoutCount:
        num(data.brownoutCount),
      wdtCount: num(data.wdtCount),
      panicCount: num(data.panicCount),
      resetReason:
        typeof data.resetReason === 'string' ? data.resetReason : null,
      uptimeMs: num(data.uptimeMs),
      epochSec: num(data.epochSec),
      ntpSynced: data.ntpSynced === true,
      validSamples: num(data.validSamples),
      totalSamples: num(data.totalSamples),
      rssi: num(data.rssi),
      device: typeof data.device === 'string' ? data.device : 'esp32-toren-01',
    };
  } catch {
    const n = Number(text);
    return !Number.isFinite(n)
      ? null
      : {
          levelPercent: clamp(n, 0, 100),
          distanceCm: null,
          candidateDistanceCm: null,
          waterHeightCm: null,
          volumeLiter: null,
          sensorEmptyCm: null,
          sensorFullCm: null,
          valid: true,
          stale: false,
          quality: null,
          qualityScore: null,
          spreadCm: null,
          firmwareVersion: null,
          levelState: null,
          sensorHealth: null,
          sensorView: null,
          probeCm: null,
          relay1: false,
          relay1Mode: null,
          relay2: false,
          relay2Mode: null,
          relayLowPct: null,
          relayHighPct: null,
          tankCapacityLiters: null,
          vinMv: null,
          vbatMv: null,
          chipTempC: null,
          tempC: null,
          bootCount: null,
          brownoutCount: null,
          wdtCount: null,
          panicCount: null,
          resetReason: null,
          uptimeMs: null,
          epochSec: null,
          ntpSynced: false,
          validSamples: null,
          totalSamples: null,
          rssi: null,
          device: 'esp32-toren-01',
        };
  }
}

function parseLogLine(text) {
  const raw = text.trim();
  const m = raw.match(/^\[(\d+)\]\[\s*(ERROR|WARN|INFO|DEBUG)\s*\]\[\s*([^\]]+?)\s*\]\s*(.*)$/);
  if (!m) {
    return { uptimeMs: null, level: 'INFO', tag: 'LOG', message: raw, raw };
  }
  return {
    uptimeMs: Number(m[1]),
    level: m[2],
    tag: m[3],
    message: m[4],
    raw,
  };
}

// Draft inputs track the current device/dashboard values; these helpers keep
// the displayed text clean (no trailing .0) while still accepting decimals.
const draftCmText = (v) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '');
const draftLitersText = (v) =>
  Number.isFinite(v) && v > 0 ? String(Math.round(v * 100) / 100) : '';
const fmtCmId = (v) =>
  Number.isFinite(v)
    ? `${(Math.round(v * 10) / 10).toLocaleString('id-ID', { maximumFractionDigits: 1 })} cm`
    : '—';

function levelStatus(pct) {
  if (pct == null) return { label: 'Menunggu data', tone: 'neutral' };
  if (pct < 15) return { label: 'Kritis', tone: 'red' };
  if (pct < 30) return { label: 'Rendah', tone: 'orange' };
  if (pct < 85) return { label: 'Normal', tone: 'green' };
  if (pct < 95) return { label: 'Hampir penuh', tone: 'orange' };
  return { label: 'Penuh', tone: 'blue' };
}

const Icon = ({ children, size = 18 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const Icons = {
  droplet: (
    <Icon size={19}>
      <path d="M12 3c3.5 4.2 6 7.3 6 10.2A6 6 0 0 1 6 13.2C6 10.3 8.5 7.2 12 3z" />
    </Icon>
  ),
  gauge: (
    <Icon>
      <path d="M4 14a8 8 0 1 1 16 0" />
      <path d="M12 14l4-4" />
      <path d="M3 18h18" />
    </Icon>
  ),
  ruler: (
    <Icon>
      <rect x="3" y="9" width="18" height="6" rx="1.5" />
      <path d="M7 9v3M11 9v3M15 9v3M19 9v3" />
    </Icon>
  ),
  waves: (
    <Icon>
      <path d="M3 9c2-2 4-2 6 0s4 2 6 0 4-2 6 0" />
      <path d="M3 15c2-2 4-2 6 0s4 2 6 0 4-2 6 0" />
    </Icon>
  ),
  chart: (
    <Icon>
      <path d="M4 4v16h16" />
      <path d="M7 15l4-5 3 3 5-7" />
    </Icon>
  ),
  clock: (
    <Icon>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7v5l3 2" />
    </Icon>
  ),
  cpu: (
    <Icon>
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4" />
    </Icon>
  ),
  terminal: (
    <Icon>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M7 9l3.5 3L7 15" />
      <path d="M13 15.5h4" />
    </Icon>
  ),
  edit: (
    <Icon size={13}>
      <path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z" />
      <path d="M13.5 6.5l3 3" />
    </Icon>
  ),
  search: (
    <Icon size={15}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" />
    </Icon>
  ),
  sun: (
    <Icon size={16}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5 5l1.4 1.4M17.6 17.6L19 19M19 5l-1.4 1.4M6.4 17.6L5 19" />
    </Icon>
  ),
  moon: (
    <Icon size={16}>
      <path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z" />
    </Icon>
  ),
  expand: (
    <Icon size={16}>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </Icon>
  ),
  bell: (
    <Icon size={16}>
      <path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 2.5h-15z" />
      <path d="M10 21a2.2 2.2 0 0 0 4 0" />
    </Icon>
  ),
  download: (
    <Icon size={16}>
      <path d="M12 3v11M7.5 10.5L12 15l4.5-4.5" />
      <path d="M4 19h16" />
    </Icon>
  ),
  update: (
    <Icon size={16}>
      <path d="M12 3v10M8 9.5l4 4 4-4" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </Icon>
  ),
  history: (
    <Icon size={16}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Icon>
  ),
  cloud: (
    <Icon size={15}>
      <path d="M7.5 18h9.2a3.8 3.8 0 0 0 .4-7.58A5.5 5.5 0 0 0 6.6 9.3 4.1 4.1 0 0 0 7.5 18z" />
    </Icon>
  ),
  wifi: (
    <Icon>
      <path d="M3.5 9.5a12.5 12.5 0 0 1 17 0" />
      <path d="M6.8 13a8 8 0 0 1 10.4 0" />
      <path d="M10.1 16.4a3.2 3.2 0 0 1 3.8 0" />
      <circle cx="12" cy="19" r="0.9" fill="currentColor" stroke="none" />
    </Icon>
  ),
};

function TankGauge({
  levelPercent,
  tone = 'blue',
  lowPct = 20,
  highPct = 90,
  measuredCm = null,
  emptyCm = null,
  stale = false,
}) {
  const hasLevel = levelPercent != null && Number.isFinite(levelPercent);
  const pct = hasLevel ? clamp(levelPercent, 0, 100) : 0;
  const topY = 44; // 100%
  const bottomY = 188; // 0%
  const innerH = bottomY - topY; // 144
  const surfaceY = bottomY - (pct / 100) * innerH;

  const safeLow = clamp(Number.isFinite(lowPct) ? lowPct : 20, 0, 95);
  const safeHigh = clamp(Number.isFinite(highPct) ? highPct : 90, 5, 100);
  const lowY = bottomY - (safeLow / 100) * innerH;
  const highY = bottomY - (safeHigh / 100) * innerH;

  // Prevent ON/OFF labels from colliding when thresholds are close together.
  let highLabelY = highY;
  let lowLabelY = lowY;
  if (lowLabelY - highLabelY < 16) {
    const mid = (highLabelY + lowLabelY) / 2;
    highLabelY = Math.max(topY + 4, mid - 8);
    lowLabelY = Math.min(bottomY - 4, highLabelY + 16);
  }

  const gradColors =
    tone === 'green'
      ? ['#52d87f', '#22b14c']
      : tone === 'orange'
        ? ['#ffb84d', '#f07b00']
        : tone === 'red'
          ? ['#ff7a70', '#e02d24']
          : ['#64B5FF', '#007AFF'];

  const beamEndY = hasLevel ? surfaceY : bottomY - 6;
  const beamRoom = beamEndY - 42;
  const ariaText = hasLevel
    ? `Visual tangki: level air ${pct.toFixed(0)} persen, batas pompa nyala ${Math.round(safeLow)} persen, mati ${Math.round(safeHigh)} persen`
    : `Visual tangki: menunggu data sensor, batas pompa nyala ${Math.round(safeLow)} persen, mati ${Math.round(safeHigh)} persen`;

  return (
    <svg className={`tank-svg${stale ? ' is-stale' : ''}`} viewBox="0 0 264 216" role="img" aria-label={ariaText}>
      <defs>
        <clipPath id="tankClip">
          <rect x="60" y="38" width="120" height="154" rx="10" />
        </clipPath>
        <linearGradient id="waterGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={gradColors[0]} />
          <stop offset="100%" stopColor={gradColors[1]} />
        </linearGradient>
      </defs>

      {/* Lid + HC-SR04 sensor */}
      <path d="M82 34 L96 15 H144 L158 34 Z" className="tank-lid" />
      <rect x="103" y="28" width="34" height="13" rx="4" className="tank-sensor" />
      <circle cx="113" cy="34.5" r="2.3" className="tank-sensor-eye" />
      <circle cx="127" cy="34.5" r="2.3" className="tank-sensor-eye" />
      <text x="163" y="27" textAnchor="start" className="tank-annot-muted">Sensor</text>

      {/* Ultrasonic beam */}
      <line
        x1="120"
        y1="41"
        x2="120"
        y2={Math.max(41, beamEndY)}
        className={`tank-beam${hasLevel ? '' : ' is-idle'}`}
        strokeDasharray="3 3.5"
      />

      {/* Shell */}
      <rect x="56" y="34" width="128" height="162" rx="14" className="tank-shell" />

      {/* Water interior */}
      <g clipPath="url(#tankClip)">
        {hasLevel && (
          <g className="tank-water-group" style={{ transform: `translateY(${surfaceY - topY}px)` }}>
            <rect x="60" y={topY} width="120" height={innerH + 22} fill="url(#waterGrad)" className="tank-water" />
            <path
              className="tank-wave"
              d={`M54 ${topY + 2} Q76 ${topY - 4} 98 ${topY + 2} T142 ${topY + 2} T186 ${topY + 2} L186 ${topY + 10} L54 ${topY + 10} Z`}
            />
            <ellipse cx="120" cy={topY} rx="60" ry="4" className="tank-surface" />
          </g>
        )}
        <rect x="67" y="44" width="10" height="142" rx="5" className="tank-highlight" />
      </g>

      {/* Pump auto thresholds inside tank */}
      <line x1="60" y1={highY} x2="184" y2={highY} className="tank-thresh-line is-high" strokeDasharray="4 3" />
      <line x1="60" y1={lowY} x2="184" y2={lowY} className="tank-thresh-line is-low" strokeDasharray="4 3" />

      {/* Live gap label next to beam if sensor distance is known and fits above surface */}
      {measuredCm != null && beamRoom >= 28 && (
        <g>
          <rect x="126" y={Math.round(41 + beamRoom / 2) - 8} width="50" height="16" rx="5" className="tank-beam-pill" />
          <text x="151" y={Math.round(41 + beamRoom / 2) + 3.5} textAnchor="middle" className="tank-beam-text">
            {fmtCmId(measuredCm)}
          </text>
        </g>
      )}

      {/* Center reading pill */}
      {hasLevel ? (
        <g>
          <rect x="90" y="102" width="60" height="28" rx="10" className="tank-center-pill" />
          <text x="120" y="121" textAnchor="middle" className="tank-center-pct">
            {pct.toFixed(0)}%
          </text>
        </g>
      ) : (
        <g>
          <rect x="76" y="99" width="88" height="34" rx="10" className="tank-center-pill is-idle" />
          <text x="120" y="114" textAnchor="middle" className="tank-center-pct is-idle">—%</text>
          <text x="120" y="127" textAnchor="middle" className="tank-center-sub">Menunggu data</text>
        </g>
      )}

      {/* Left scale ticks */}
      {[0, 50, 100].map((v) => {
        const y = bottomY - (v / 100) * innerH;
        return (
          <g key={v} className="tank-tick">
            <line x1="51" y1={y} x2="56" y2={y} />
            <text x="48" y={y + 3.5} textAnchor="end">{v}%</text>
          </g>
        );
      })}

      {/* Right pump threshold tags */}
      <g className="tank-thresh-tag is-high">
        <line x1="184" y1={highY} x2="189" y2={highLabelY} />
        <circle cx="192" cy={highLabelY} r="2.5" />
        <text x="198" y={highLabelY + 3.5}>OFF {Math.round(safeHigh)}%</text>
      </g>
      <g className="tank-thresh-tag is-low">
        <line x1="184" y1={lowY} x2="189" y2={lowLabelY} />
        <circle cx="192" cy={lowLabelY} r="2.5" />
        <text x="198" y={lowLabelY + 3.5}>ON {Math.round(safeLow)}%</text>
      </g>

      {/* Bottom base reference */}
      <text x="120" y="210" textAnchor="middle" className="tank-annot-muted">
        {emptyCm != null ? `Dasar · ${fmtCmId(emptyCm)}` : 'Dasar wadah'}
      </text>
    </svg>
  );
}

function smoothLinePath(pts) {
  if (pts.length < 2) return '';
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

function HistoryChart({ points }) {
  const [hover, setHover] = useState(null);
  const W = 660;
  const H = 150;
  const padL = 38;
  const padR = 26;
  const padT = 14;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  if (points.length < 2) {
    return <div className="chart-empty">Belum ada data yang cukup untuk grafik.</div>;
  }

  const xy = points.map((p, i) => [
    padL + (i / (points.length - 1)) * innerW,
    padT + (1 - p.level / 100) * innerH,
  ]);
  const linePath = smoothLinePath(xy);
  const baseY = padT + innerH;
  const areaPath = `${linePath} L ${padL + innerW} ${baseY} L ${padL} ${baseY} Z`;
  const thresholdY = padT + (1 - 90 / 100) * innerH;

  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const x = ((e.clientX - rect.left) / rect.width) * W;
    const idx = clamp(Math.round(((x - padL) / innerW) * (points.length - 1)), 0, points.length - 1);
    setHover(idx);
  };
  const hoverPt = hover != null && points[hover] ? points[hover] : null;
  const hoverXY = hoverPt ? xy[hover] : null;
  const tipX = hoverXY ? clamp(hoverXY[0] - 59, padL, padL + innerW - 118) : 0;
  const tipY = hoverXY ? (hoverXY[1] > 72 ? hoverXY[1] - 46 : hoverXY[1] + 14) : 0;

  return (
    <svg
      className="chart-svg"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Grafik riwayat level air"
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
    >
      <defs>
        <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#007AFF" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#007AFF" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {[0, 50, 100].map((v) => {
        const y = padT + (1 - v / 100) * innerH;
        return (
          <g key={v} className="chart-grid">
            <line x1={padL} y1={y} x2={padL + innerW} y2={y} />
            <text x={padL - 8} y={y + 4} textAnchor="end">{v}%</text>
          </g>
        );
      })}
      <line x1={padL} y1={thresholdY} x2={padL + innerW} y2={thresholdY} className="chart-threshold" />
      <text x={padL + innerW} y={thresholdY - 5} textAnchor="end" className="chart-threshold-label">ambang 90%</text>
      <path d={areaPath} fill="url(#areaGrad)" />
      <path d={linePath} className="chart-line" />
      <circle cx={xy[xy.length - 1][0]} cy={xy[xy.length - 1][1]} r="10" className="chart-dot-halo" />
      <circle cx={xy[xy.length - 1][0]} cy={xy[xy.length - 1][1]} r="5" className="chart-dot" />
      {hoverPt && hoverXY && (
        <g className="chart-tooltip" pointerEvents="none">
          <circle cx={hoverXY[0]} cy={hoverXY[1]} r="6" className="chart-hover-dot" />
          <rect x={tipX} y={tipY} width="118" height="34" rx="9" />
          <text x={tipX + 10} y={tipY + 15} className="chart-tooltip-level">
            {`${hoverPt.level.toFixed(1)}%`}
          </text>
          <text x={tipX + 10} y={tipY + 28} className="chart-tooltip-time">
            {new Date(hoverPt.t).toLocaleTimeString('id-ID')}
          </text>
        </g>
      )}
    </svg>
  );
}

// Probe WebGL2 di chunk utama (tanpa import three): perangkat tanpa WebGL2
// (WebView lama / Safari <15) tidak pernah mengunduh chunk 3D dan tetap
// mendapat gauge 2D. Konteks probe segera dilepas agar tidak menghabiskan slot.
const WEBGL2_OK = (() => {
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2');
    if (gl) {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return true;
    }
    return false;
  } catch {
    return false;
  }
})();

// Tank3D hanya dipakai halaman khusus #/3d (diimpor statis oleh Tank3DPage).
const Tank3DPage = lazy(() => import('./pages/Tank3DPage.jsx'));
const UltrasonicTestPage = lazy(() => import('./pages/UltrasonicTestPage.jsx'));
const LogPage = lazy(() => import('./pages/LogPage.jsx'));
const HistoryPage = lazy(() => import('./pages/HistoryPage.jsx'));

// Boundary khusus panel 3D: kegagalan muat chunk three / throw saat init
// tidak boleh menumbangkan dashboard (MQTT, gauge, log tetap jalan).
class Tank3DErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
}

export default function App() {
  const [reading, setReading] = useState(null);
  const [receivedAt, setReceivedAt] = useState(null);
  const [history, setHistory] = useState([]);
  const [historyEntries, setHistoryEntries] = useState(() =>
    loadHistoryEntries(typeof localStorage !== 'undefined' ? localStorage : null),
  );
  const histTrackRef = useRef({
    wasOffline: null,
    onlineId: null,
    offlineId: null,
    flowState: 'stabil',
    flowId: null,
    pumpOn: false,
    pumpId: null,
    lastAlert: 'normal',
    lastBootCount: null,
    lastUptimeMs: null,
  });
  const [connection, setConnection] = useState(MQTT_WS_URL ? 'connecting' : 'offline');
  const [range, setRange] = useState('live');
  const [logs, setLogs] = useState([]);
  const logPausedRef = useRef(false);
  // (viewport/filter log kini internal LogPanel)
  const [usbConnected, setUsbConnected] = useState(false);
  const [bridgeLink, setBridgeLink] = useState(false);
  const usbPortRef = useRef(null);
  const usbReaderRef = useRef(null);
  const usbWriterRef = useRef(null);
  const usbConnectedRef = useRef(false);
  const bridgeWsRef = useRef(null);
  const pendingCmdRef = useRef(null);  // perintah yang menunggu respons device (ack tracking)
  const [heroUnit, setHeroUnit] = useState('%');
  // (Panel 3D inline dihapus dari dashboard; 3D hanya di halaman khusus.)
  const [localCapacity, setLocalCapacity] = useState(() => {
    const v = Number(lsGet('toren-capacity') || 0);
    return Number.isFinite(v) && v > 0 ? v : 0;
  });
  const [customDiameterCm, setCustomDiameterCm] = useState(() => {
    const v = Number(lsGet('toren-diameter') || 0);
    return Number.isFinite(v) && v >= 4 && v <= 400 ? Math.round(v * 10) / 10 : null;
  });
  const [refTempSetting, setRefTempSetting] = useState(() => {
    const raw = lsGet('toren-ref-temp');
    if (raw == null || raw === '') return 28;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 && v <= 60 ? Math.round(v * 10) / 10 : 28;
  });
  const [cloudUser, setCloudUser] = useState(null);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const cloudUserRef = useRef(null);
  cloudUserRef.current = cloudUser;
  const lastCloudSyncRef = useRef(new Map());
  const [themeMode, setThemeMode] = useState(
    () => lsGet('toren-theme') || 'system',
  );
  const [notifyEnabled, setNotifyEnabled] = useState(
    () => lsGet('toren-notify') === '1',
  );
  const [deviceStatus, setDeviceStatus] = useState(MQTT_WS_URL ? 'unknown' : 'offline');
  const [clockNow, setClockNow] = useState(() => new Date());
  const [otaOpen, setOtaOpen] = useState(false);
  const [otaPassword, setOtaPassword] = useState('');
  const [otaError, setOtaError] = useState('');
  const [latestRelease, setLatestRelease] = useState(null);
  const [popup, setPopup] = useState(null);  // {tone:'info'|'warn', title, message}
  const [capDraft, setCapDraft] = useState('');
  const [diameterDraft, setDiameterDraft] = useState('');
  const [refTempDraft, setRefTempDraft] = useState('28');
  const [emptyCmDraft, setEmptyCmDraft] = useState('');
  const [fullCmDraft, setFullCmDraft] = useState('');
  const [relayLowDraft, setRelayLowDraft] = useState('20');
  const [relayHighDraft, setRelayHighDraft] = useState('90');
  const [otaProgressOpen, setOtaProgressOpen] = useState(false);
  const [otaStartedAt, setOtaStartedAt] = useState(0);
  const mqttClientRef = useRef(null);
  const prevReadingKeyRef = useRef(null);
  const [view, navigate] = useHashView();
  const viewRef = useRef(view);
  viewRef.current = view;
  // Android hardware back (APK only): without a @capacitor/app listener the
  // activity finishes on back even from #/3d pages. Walk WebView hash history
  // when possible; on a cold deep-link page (no predecessor entry) replace to
  // the dashboard root instead of exiting; at root, exit the app.
  useEffect(() => {
    let handle = null;
    let cancelled = false;
    (async () => {
      try {
        const core = await import('@capacitor/core');
        if (cancelled || !core.Capacitor?.isNativePlatform()) return;
        const { App: CapApp } = await import('@capacitor/app');
        if (cancelled) return;
        handle = await CapApp.addListener('backButton', ({ canGoBack }) => {
          if (canGoBack) {
            window.history.back();
          } else if (isPageView(viewRef.current)) {
            window.history.replaceState(null, '', '#ringkasan');
            window.dispatchEvent(new HashChangeEvent('hashchange'));
          } else {
            CapApp.exitApp();
          }
        });
      } catch {
        // Plugin absent (web build) — browser/Pages back behavior unchanged.
      }
    })();
    return () => {
      cancelled = true;
      handle?.remove();
    };
  }, []);

  const bridgeManualCloseRef = useRef(false);
  const clientFlowRef = useRef({ samples: [], state: 'stabil', startH: 0, startPct: 0, extremeH: 0, lastMoveMs: 0, deltaCm: 0, deltaPct: 0, sessionType: 'stabil' });

  const pushReading = (rawReading) => {
    const now = new Date();
    const nowMs = now.getTime();
    let r = rawReading;

    // Fallback deteksi aliran di browser bila firmware lama belum mengirim flowState.
    if (r.flowState == null && r.valid !== false && !r.stale && r.waterHeightCm != null && r.levelPercent != null) {
      const cf = clientFlowRef.current;
      const prevSample = cf.samples[cf.samples.length - 1];
      if (!prevSample || nowMs - prevSample.t >= 1000) {
        cf.samples = [...cf.samples.filter((s) => nowMs - s.t <= 45000), { t: nowMs, h: r.waterHeightCm, pct: r.levelPercent }];
      }
      let rateCmMin = 0;
      let netDh = 0;
      if (cf.samples.length >= 4) {
        const base = cf.samples[0];
        const last = cf.samples[cf.samples.length - 1];
        netDh = last.h - base.h;
        const spanSec = (last.t - base.t) / 1000;
        if (spanSec >= 5) {
          const n = cf.samples.length;
          let sumT = 0, sumH = 0;
          for (const s of cf.samples) { sumT += (s.t - base.t) / 1000; sumH += s.h - base.h; }
          const meanT = sumT / n, meanH = sumH / n;
          let num = 0, den = 0;
          for (const s of cf.samples) {
            const dt = (s.t - base.t) / 1000 - meanT;
            num += dt * (s.h - base.h - meanH);
            den += dt * dt;
          }
          if (den > 0.01) rateCmMin = (num / den) * 60;
        }
      }
      if (cf.state === 'stabil') {
        if (rateCmMin >= 0.3 && netDh >= 0.55) {
          cf.state = 'mengisi'; cf.sessionType = 'mengisi'; cf.startH = cf.samples[0].h; cf.startPct = cf.samples[0].pct; cf.extremeH = r.waterHeightCm; cf.lastMoveMs = nowMs;
        } else if (rateCmMin <= -0.3 && netDh <= -0.55) {
          cf.state = 'berkurang'; cf.sessionType = 'berkurang'; cf.startH = cf.samples[0].h; cf.startPct = cf.samples[0].pct; cf.extremeH = r.waterHeightCm; cf.lastMoveMs = nowMs;
        }
      } else if (cf.state === 'mengisi') {
        if (r.waterHeightCm > cf.extremeH + 0.15) { cf.extremeH = r.waterHeightCm; cf.lastMoveMs = nowMs; }
        cf.deltaCm = Math.max(0, r.waterHeightCm - cf.startH);
        cf.deltaPct = Math.max(0, r.levelPercent - cf.startPct);
        if (rateCmMin < 0.12 && nowMs - cf.lastMoveMs >= 25000) cf.state = 'stabil';
      } else if (cf.state === 'berkurang') {
        if (r.waterHeightCm < cf.extremeH - 0.15) { cf.extremeH = r.waterHeightCm; cf.lastMoveMs = nowMs; }
        cf.deltaCm = Math.min(0, r.waterHeightCm - cf.startH);
        cf.deltaPct = Math.min(0, r.levelPercent - cf.startPct);
        if (rateCmMin > -0.12 && nowMs - cf.lastMoveMs >= 25000) cf.state = 'stabil';
      }
      r = {
        ...r,
        flowState: cf.state,
        flowRateCmMin: rateCmMin,
        sessionActive: cf.state !== 'stabil',
        sessionType: cf.sessionType,
        sessionDeltaCm: cf.deltaCm,
        sessionDeltaPct: cf.deltaPct,
        sessionStartPct: cf.startPct,
      };
    }

    setReading(r);
    // Bacaan stale/invalid numerik = nilai terakhir ditahan: jangan segarkan
    // receivedAt dan jangan tambahkan titik historis baru (anti-flatline palsu).
    if (r.valid !== false && !r.stale) {
      setReceivedAt(now);
      // Bacaan di atas titik penuh (objek asing di depan sensor dsb.) tidak
      // masuk riwayat: persennya ter-clamp 100% dan akan mengotori grafik.
      if (r.levelPercent != null && r.sensorView !== 'di-atas-penuh') {
        setHistory((prev) => [...prev.slice(-599), { t: nowMs, level: r.levelPercent }]);
      }
    }
  };

  const pushLogText = (text) => {
    if (text.startsWith('PAYLOAD ')) {
      // Firmware dev (ENV_DEV) memancarkan payload JSON level via serial agar
      // mode USB lokal menampilkan bacaan asli tanpa MQTT.
      const parsed = parsePayload(text.slice('PAYLOAD '.length));
      if (parsed) pushReading(parsed);
      return;
    }
    const entry = { ...parseLogLine(text), receivedAt: new Date() };
    // Ack tracking diproses SEBELUM cek pause: respons device tetap membatalkan
    // timer timeout meski panel sedang di-pause (barisnya sendiri tetap disembunyikan).
    const pending = pendingCmdRef.current;
    let ackFailed = false;
    if (pending) {
      ackFailed =
        /tidak terkirim|gagal terkirim/i.test(text) &&
        (entry.tag === 'USB' || text.includes(pending.label) || text.includes(pending.cmd));
      const acked =
        ackFailed ||
        text.includes(`Perintah serial diterima: ${pending.cmd}`) ||
        (entry.tag === 'PONG' && pending.cmd.startsWith('ping')) ||
        (entry.tag === 'OTA' && pending.cmd === 'ota') ||
        (entry.tag === 'WIFI' && pending.cmd.startsWith('wifi')) ||
        (entry.tag === 'MQTT' && pending.cmd.startsWith('mqtt')) ||
        (entry.tag === 'PWR' && pending.cmd === 'power') ||
        (entry.tag === 'VOL' && pending.cmd.startsWith('volcal')) ||
        (entry.tag === 'CAL' && (pending.cmd.startsWith('cal') || pending.cmd.startsWith('autocal'))) ||
        (entry.tag === 'RELAY' && pending.cmd.startsWith('relay')) ||
        (entry.tag === 'FLOW' && (pending.cmd.startsWith('session') || pending.cmd.startsWith('daily'))) ||
        (entry.tag === 'CMD' && pending.cmd.startsWith('tank')) ||
        (entry.tag === 'SENS' && (pending.cmd === 'sensor' || pending.cmd.startsWith('target')));
      if (acked) {
        clearTimeout(pending.timer);
        pendingCmdRef.current = null;
        const label = pending.label;
        const wasFailed = ackFailed;
        setTimeout(() => {
          if (logPausedRef.current) return;
          const up = String(Date.now() % 1000000).padStart(6, '0');
          pushLogText(
            wasFailed
              ? `[${up}][WARN ][CMD ] Bridge/gateway merespons kegagalan untuk ${label}.`
              : `[${up}][INFO ][CMD ] Respons device diterima: ${label}`,
          );
        }, 0);
      }
    }
    if (logPausedRef.current) return;
    setLogs((prev) => [...prev.slice(-299), entry]);
  };

  const handleLogPausedChange = (paused) => {
    logPausedRef.current = paused;
  };
  const openOtaSheet = () => {
    setOtaError('');
    setOtaPassword('');
    setOtaOpen(true);
  };

  // (auto-scroll log kini di LogPanel berdasarkan visibleLogs lokal)

  useEffect(() => {
    const id = setInterval(() => setClockNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  // Dev saja: sambungkan ke bridge USB lokal (npm run dev:usb) untuk log + perintah asli.
  // Reconnect otomatis tiap 2 dtk bila socket mati (bridge restart / start belakangan);
  // tidak reconnect setelah disconnect manual via tombol USB.
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    let ws = null;
    let retryTimer = null;
    let disposed = false;
    const connect = () => {
      if (disposed) return;
      try {
        ws = new WebSocket(USB_BRIDGE_URL);
      } catch {
        retryTimer = setTimeout(connect, 2000);
        return;
      }
      bridgeWsRef.current = ws;
      ws.onopen = () => {
        setBridgeLink(true);
        const up = String(Date.now() % 1000000).padStart(6, '0');
        pushLogText(`[${up}][INFO ][USB  ] Terhubung ke bridge USB lokal ${USB_BRIDGE_URL}`);
      };
      ws.onmessage = (ev) => {
        let data;
        try {
          data = JSON.parse(ev.data);
        } catch {
          pushLogText(String(ev.data));
          return;
        }
        if (data.type === 'log' && data.line) {
          pushLogText(data.line);
        } else if (data.type === 'status' && !usbPortRef.current) {
          const on = Boolean(data.serialConnected);
          usbConnectedRef.current = on;
          setUsbConnected(on);
        }
      };
      ws.onclose = () => {
        setBridgeLink(false);
        if (bridgeWsRef.current === ws) bridgeWsRef.current = null;
        if (!usbPortRef.current) {
          usbConnectedRef.current = false;
          setUsbConnected(false);
        }
        if (!disposed && !bridgeManualCloseRef.current) {
          retryTimer = setTimeout(connect, 2000);
        }
      };
      ws.onerror = () => {};
    };
    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        ws?.close();
      } catch {
        // abaikan
      }
      if (bridgeWsRef.current === ws) bridgeWsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (themeMode === 'system') root.removeAttribute('data-theme');
    else root.dataset.theme = themeMode;
    lsSet('toren-theme', themeMode);
  }, [themeMode]);

  useEffect(() => {
    if (!otaOpen || !GITHUB_OWNER || !GITHUB_REPO) return;
    let cancelled = false;
    fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data) setLatestRelease(data.tag_name || null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [otaOpen]);

  useEffect(() => {
    // Hanya dua mode data nyata: USB lokal (bridge/WebSerial) atau MQTT web.
    // Tanpa keduanya dashboard OFFLINE — tidak ada data simulasi.
    if (!MQTT_WS_URL) return undefined;

    const client = mqtt.connect(MQTT_WS_URL, {
      username: MQTT_USERNAME || undefined,
      password: MQTT_PASSWORD || undefined,
      reconnectPeriod: 10000,
      connectTimeout: 30000,
      keepalive: 120,
    });
    mqttClientRef.current = client;

    client.on('connect', () => {
      setConnection('connected');
      client.subscribe([MQTT_TOPIC, MQTT_LOG_TOPIC, MQTT_STATUS_TOPIC], (err) => {
        if (err) setConnection('error');
      });
    });
    client.on('message', (topic, payload) => {
      const text = payload.toString().trim();
      if (topic === MQTT_LOG_TOPIC) {
        pushLogText(text);
        return;
      }
      if (topic === MQTT_STATUS_TOPIC) {
        setDeviceStatus(text === 'online' ? 'online' : text === 'offline' ? 'offline' : 'unknown');
        return;
      }
      const parsed = parsePayload(text);
      if (parsed) pushReading(parsed);
    });
    client.on('error', () => setConnection('error'));
    client.on('close', () => setConnection((c) => (c === 'error' ? c : 'disconnected')));
    client.on('offline', () => setConnection('disconnected'));

    return () => {
      mqttClientRef.current = null;
      client.end(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visibleHistory = useMemo(() => {
    if (range === 'live') return history.slice(-80);
    const minutes = range === '10m' ? 10 : 60;
    const cutoff = Date.now() - minutes * 60 * 1000;
    return history.filter((p) => p.t >= cutoff);
  }, [history, range]);

  // (visibleLogs/copyLogs kini internal LogPanel)

  const fakeUp = () => String(Date.now() % 1000000).padStart(6, '0');

  const clearPendingCmd = () => {
    if (pendingCmdRef.current) {
      clearTimeout(pendingCmdRef.current.timer);
      pendingCmdRef.current = null;
    }
  };

  // Lacak respons device: bila 15 dtk tidak ada log balasan, beri peringatan jelas
  // di panel log (dan popup khusus untuk OTA) — perintah tidak hilang diam-diam.
  const registerPendingCmd = (label, cmd) => {
    clearPendingCmd();
    pendingCmdRef.current = {
      label,
      cmd,
      timer: setTimeout(() => {
        if (!pendingCmdRef.current) return;
        pendingCmdRef.current = null;
        pushLogText(
          `[${fakeUp()}][WARN ][CMD ] Tidak ada respons device untuk ${label} (${cmd}) dalam 15 detik — cek device online, topik cmd, atau kabel USB.`,
        );
        if (cmd === 'ota') {
          setPopup({
            tone: 'warn',
            title: 'OTA tidak direspons',
            message:
              'Perangkat tidak mengirim log OTA dalam 15 detik. Pastikan ESP32 online dan terhubung ke broker, lalu coba lagi.',
          });
        }
      }, 15000),
    };
  };

  // Transport nyata ke ESP32: USB langsung, bridge USB lokal (dev), atau MQTT.
  const hasDeviceTransport = () =>
    Boolean(
      (usbConnectedRef.current && usbWriterRef.current) ||
        (bridgeWsRef.current && bridgeWsRef.current.readyState === 1) ||
        (mqttClientRef.current && connection === 'connected'),
    );

  const deviceCommand = (label, cmd) => {
    // USB terhubung: perintah dikirim langsung ke ESP32 lewat kabel USB.
    if (usbConnectedRef.current && usbWriterRef.current) {
      registerPendingCmd(label, cmd);
      const data = new TextEncoder().encode(`${cmd}\n`);
      usbWriterRef.current
        .write(data)
        .then(() =>
          pushLogText(`[${fakeUp()}][INFO ][CMD ] ${label} terkirim via USB: ${cmd}`),
        )
        .catch(() => {
          clearPendingCmd();
          pushLogText(`[${fakeUp()}][WARN ][CMD ] ${label} gagal terkirim via USB.`);
        });
      return;
    }
    // Bridge USB lokal (dev): perintah lewat kabel USB, responsnya log asli device.
    if (bridgeWsRef.current && bridgeWsRef.current.readyState === 1) {
      registerPendingCmd(label, cmd);
      try {
        bridgeWsRef.current.send(JSON.stringify({ cmd }));
      } catch {
        clearPendingCmd();
        pushLogText(`[${fakeUp()}][WARN ][CMD ] ${label} gagal terkirim via USB bridge.`);
        return;
      }
      pushLogText(`[${fakeUp()}][INFO ][CMD ] ${label} terkirim via USB bridge: ${cmd}`);
      return;
    }
    const client = mqttClientRef.current;
    if (client && connection === 'connected') {
      registerPendingCmd(label, cmd);
      client.publish(MQTT_CMD_TOPIC, cmd, { qos: 1 }, (err) => {
        if (err) {
          clearPendingCmd();
          pushLogText(`[${fakeUp()}][WARN ][CMD ] ${label} gagal terkirim via MQTT: ${err.message}`);
        } else {
          pushLogText(
            `[${fakeUp()}][INFO ][CMD ] ${label} terkirim via MQTT (QoS1) -> ${MQTT_CMD_TOPIC}: ${cmd} (menunggu respons device)`,
          );
        }
      });
      return;
    }
    if (MQTT_WS_URL) {
      pushLogText(`[${fakeUp()}][WARN ][CMD ] ${label} tidak terkirim: MQTT belum terhubung ke broker.`);
      return;
    }
    // Offline: tidak ada transport nyata (USB/MQTT) — gagal langsung, tanpa simulasi.
    pushLogText(`[${fakeUp()}][WARN ][CMD ] ${label} tidak terhubung ke device — perintah tidak dikirim: ${cmd}`);
  };

  const disconnectUsb = async () => {
    if (bridgeWsRef.current) {
      const ws = bridgeWsRef.current;
      bridgeManualCloseRef.current = true;
      bridgeWsRef.current = null;
      setBridgeLink(false);
      try {
        ws.close();
      } catch {
        // socket sudah tertutup
      }
      pushLogText(`[${fakeUp()}][INFO ][USB  ] Bridge USB lokal terputus.`);
    }
    if (!usbPortRef.current) {
      usbConnectedRef.current = false;
      setUsbConnected(false);
      return;
    }
    const readerToCancel = usbReaderRef.current;
    const writerToRelease = usbWriterRef.current;
    const portToClose = usbPortRef.current;
    usbConnectedRef.current = false;
    setUsbConnected(false);
    try {
      await readerToCancel?.cancel();
    } catch {
      // reader sudah selesai
    }
    try {
      readerToCancel?.releaseLock();
    } catch {
      // lock sudah lepas
    }
    try {
      writerToRelease?.releaseLock();
    } catch {
      // lock sudah lepas
    }
    try {
      await portToClose?.close();
    } catch {
      // port sudah tertutup
    }
    usbReaderRef.current = null;
    usbWriterRef.current = null;
    usbPortRef.current = null;
    pushLogText(`[${fakeUp()}][INFO ][USB  ] USB serial terputus.`);
  };

  const connectUsb = async () => {
    if (!USB_SUPPORTED) {
      setPopup({
        tone: 'warn',
        title: 'USB tidak didukung browser',
        message: 'Web Serial hanya tersedia di Chrome/Edge desktop. Buka halaman ini di Chrome/Edge lalu coba lagi.',
      });
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      usbPortRef.current = port;
      usbWriterRef.current = port.writable.getWriter();
      usbConnectedRef.current = true;
      setUsbConnected(true);
      pushLogText(
        `[${fakeUp()}][INFO ][USB  ] Terhubung ke USB serial 115200. Tombol Ping/Cek WiFi/Cek MQTT kini lewat kabel USB.`,
      );
      const reader = port.readable.getReader();
      usbReaderRef.current = reader;
      const decoder = new TextDecoder();
      let buffer = '';
      (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (line) pushLogText(line);
            }
          }
        } catch (e) {
          if (usbConnectedRef.current) {
            pushLogText(`[${fakeUp()}][WARN ][USB  ] Koneksi USB terputus: ${e?.message || e}`);
          }
        } finally {
          buffer += decoder.decode();
          if (buffer.trim()) pushLogText(buffer.trim());
          try {
            reader.releaseLock();
          } catch {
            // lock sudah lepas
          }
          if (usbPortRef.current === port) {
            usbPortRef.current = null;
            usbWriterRef.current = null;
            usbReaderRef.current = null;
            if (!bridgeWsRef.current) {
              usbConnectedRef.current = false;
              setUsbConnected(false);
            }
          }
        }
      })();
    } catch (e) {
      if (usbPortRef.current) {
        try {
          usbWriterRef.current?.releaseLock();
        } catch {
          // lock sudah lepas
        }
        try {
          await usbPortRef.current.close();
        } catch {
          // port sudah tertutup
        }
        usbPortRef.current = null;
        usbWriterRef.current = null;
        usbReaderRef.current = null;
        usbConnectedRef.current = false;
        setUsbConnected(false);
      }
      if (e?.name !== 'NotFoundError') {
        pushLogText(`[${fakeUp()}][WARN ][USB  ] Gagal terhubung USB: ${e?.message || e}`);
      }
    }
  };

  const toggleNotifications = async () => {
    if (notifyEnabled) {
      setNotifyEnabled(false);
      lsSet('toren-notify', '0');
      return;
    }
    if ('Notification' in window) {
      let perm = 'denied';
      try {
        perm = await Notification.requestPermission();
      } catch {
        perm = 'denied';
      }
      if (perm !== 'granted') {
        pushLogText(`[${fakeUp()}][WARN ][CMD ] Notifikasi browser ditolak izinnya.`);
        return;
      }
    }
    setNotifyEnabled(true);
    lsSet('toren-notify', '1');
    pushLogText(`[${fakeUp()}][INFO ][CMD ] Notifikasi peringatan level aktif.`);
  };

  const toggleTheme = () => {
    setThemeMode((prev) => (prev === 'system' ? 'light' : prev === 'light' ? 'dark' : 'system'));
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      // Fullscreen may be unavailable in some embedded webviews.
    }
  };

  // (downloadLogs kini internal LogPanel)

  const submitOta = (e) => {
    e.preventDefault();
    if (otaPassword !== OTA_PASSWORD) {
      setOtaError('Kata sandi salah.');
      return;
    }
    setOtaError('');
    setOtaPassword('');
    setOtaOpen(false);
    setOtaStartedAt(Date.now());
    setOtaProgressOpen(true);
    deviceCommand('Cek OTA', 'ota');
  };

  // Lintas ambang level / stale -> satu entri EVENT di panel log (+ notifikasi bila diizinkan).
  useEffect(() => {
    if (!reading) return;
    const key = reading.stale
      ? 'stale'
      : reading.alertState === 'bocor'
        ? 'bocor'
        : reading.alertState === 'pompa-lama'
          ? 'pompa-lama'
          : reading.alertState === 'luber'
            ? 'luber'
            : reading.valid === false
              ? 'no-echo'
              : reading.levelPercent == null
                ? 'none'
                : reading.levelPercent < 15
                  ? 'kritis'
                  : reading.levelPercent >= 90
                    ? 'hampir-penuh'
                    : 'normal';
    const prev = prevReadingKeyRef.current;
    prevReadingKeyRef.current = key;
    if (prev === null || prev === key) return;
    const up = String(reading.uptimeMs ?? Math.floor(performance.now())).padStart(6, '0');
    const msg =
      key === 'stale'
        ? 'Data sensor basi (tidak ada echo valid baru).'
        : key === 'bocor'
          ? 'Indikasi kebocoran / keran lupa ditutup (air turun terus >= 45 menit).'
          : key === 'pompa-lama'
            ? 'Pengisian berlangsung lama (>= 60 menit) belum penuh — periksa pompa.'
            : key === 'luber'
              ? 'Peringatan luber: air melampaui batas aman penuh!'
              : key === 'no-echo'
                ? 'Sensor belum mendapat echo sama sekali.'
                : key === 'kritis'
                  ? `Level KRITIS ${reading.levelPercent.toFixed(1)}%.`
                  : key === 'hampir-penuh'
                    ? `Level hampir penuh ${reading.levelPercent.toFixed(1)}%.`
                    : key === 'none'
                      ? 'Data sensor hilang — level tidak tersedia.'
                      : `Level kembali normal (${prev} -> normal).`;
    pushLogText(`[${up}][WARN ][EVENT] ${msg}`);
    if (notifyEnabled && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification('Level Air Toren', { body: msg });
      } catch {
        // Konstruktor Notification tidak tersedia di beberapa browser mobile.
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading]);

  const deviceOffline = !usbConnected && (connection !== 'connected' || deviceStatus === 'offline');
  const water = computeWaterBreakdown(reading, localCapacity);
  const activePreset = CONTAINER_PRESETS.find(
    (preset) =>
      Math.abs(water.emptyCm - preset.emptyCm) < 0.6 &&
      Math.abs(water.fullCm - preset.fullCm) < 0.6,
  );
  const targetInfo = water.target;

  // Persist operational history (pengisian, pemakaian, waktu mati, pompa, restart, peringatan).
  useEffect(() => {
    saveHistoryEntries(typeof localStorage !== 'undefined' ? localStorage : null, historyEntries);
  }, [historyEntries]);

  const effectiveRefTemp = reading?.tempC != null ? reading.tempC : refTempSetting;
  const sampleFailInfo = useMemo(() => {
    if (!reading || deviceOffline) return null;
    const total = reading.totalSamples;
    const valid = reading.validSamples;
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(valid)) return null;
    const clampedValid = clamp(valid, 0, total);
    const rejected = Math.max(0, total - clampedValid);
    const failRatePct = (rejected / total) * 100;
    return { valid: clampedValid, total, rejected, failRatePct };
  }, [reading, deviceOffline]);

  const syncSettingsToCloud = (overrides = {}) => {
    const u = cloudUserRef.current;
    if (!u?.emailVerified) return;
    const payload = {
      customDiameterCm: Object.prototype.hasOwnProperty.call(overrides, 'customDiameterCm')
        ? overrides.customDiameterCm
        : customDiameterCm,
      refTempC: Object.prototype.hasOwnProperty.call(overrides, 'refTempC')
        ? overrides.refTempC
        : refTempSetting,
      localCapacityLiters: Object.prototype.hasOwnProperty.call(overrides, 'localCapacityLiters')
        ? overrides.localCapacityLiters
        : (localCapacity > 0 ? localCapacity : null),
      selectedPresetId: Object.prototype.hasOwnProperty.call(overrides, 'selectedPresetId')
        ? overrides.selectedPresetId
        : (activePreset?.id ?? ''),
    };
    saveDeviceSettingsToCloud(u.uid, payload).catch(() => {});
  };

  const syncHistoryEntryToCloud = (entry, force = false) => {
    const u = cloudUserRef.current;
    if (!u?.emailVerified || !entry?.id) return;
    const now = Date.now();
    const last = lastCloudSyncRef.current.get(entry.id) ?? 0;
    if (!force && now - last < 15000) return;
    lastCloudSyncRef.current.set(entry.id, now);
    upsertHistoryEntryToCloud(u.uid, entry).catch(() => {});
  };

  // Subscribe to Firebase Auth & hydrate settings/history from Firestore when signed in.
  useEffect(() => {
    const unsub = subscribeAuth(async (user) => {
      setCloudUser(user || null);
      cloudUserRef.current = user || null;
      if (!user || !user.emailVerified) return;
      setCloudSyncing(true);
      try {
        const [cloudSettings, cloudHistory] = await Promise.all([
          loadDeviceSettingsFromCloud(user.uid),
          loadHistoryFromCloud(user.uid),
        ]);
        if (cloudSettings) {
          if (typeof cloudSettings.refTempC === 'number' && Number.isFinite(cloudSettings.refTempC)) {
            const t = clamp(cloudSettings.refTempC, 0, 60);
            setRefTempSetting(t);
            lsSet('toren-ref-temp', String(t));
          }
          if (
            typeof cloudSettings.customDiameterCm === 'number' &&
            cloudSettings.customDiameterCm >= 4 &&
            cloudSettings.customDiameterCm <= 400
          ) {
            setCustomDiameterCm(cloudSettings.customDiameterCm);
            lsSet('toren-diameter', String(cloudSettings.customDiameterCm));
          } else if (cloudSettings.customDiameterCm === null) {
            setCustomDiameterCm(null);
            lsSet('toren-diameter', '');
          }
          if (
            typeof cloudSettings.localCapacityLiters === 'number' &&
            cloudSettings.localCapacityLiters > 0
          ) {
            setLocalCapacity(cloudSettings.localCapacityLiters);
            lsSet('toren-capacity', String(cloudSettings.localCapacityLiters));
          }
        }
        if (Array.isArray(cloudHistory) && cloudHistory.length > 0) {
          setHistoryEntries((prev) => mergeHistoryLists(prev, cloudHistory));
        }
      } catch {
        // Keep local data silently if initial cloud fetch fails.
      } finally {
        setCloudSyncing(false);
      }
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, []);

  const handleCloudSignIn = async () => {
    setCloudSyncing(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      const code = err?.code || '';
      if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setPopup({
          tone: 'warn',
          title: 'Gagal masuk Cloud',
          message: 'Tidak dapat terhubung ke akun Google untuk sinkronisasi Firebase. Coba lagi.',
        });
      }
    } finally {
      setCloudSyncing(false);
    }
  };

  const handleCloudSignOut = async () => {
    try {
      await signOutUser();
    } catch {
      setPopup({
        tone: 'warn',
        title: 'Gagal keluar Cloud',
        message: 'Tidak dapat keluar dari akun Firebase saat ini.',
      });
    }
  };

  const handleClearHistory = () => {
    setHistoryEntries([]);
    lastCloudSyncRef.current.clear();
    const u = cloudUserRef.current;
    if (u?.emailVerified) {
      clearHistoryInCloud(u.uid).catch(() => {});
    }
  };

  // Track online (waktu hidup) and offline (waktu mati) intervals automatically.
  useEffect(() => {
    const tr = histTrackRef.current;
    const nowMs = Date.now();
    const source = usbConnected ? 'USB' : 'MQTT/WiFi';
    if (tr.wasOffline === null) {
      tr.wasOffline = deviceOffline;
      if (!deviceOffline) {
        const id = `on-${nowMs}`;
        tr.onlineId = id;
        const entry = {
          id,
          type: 'online',
          startMs: nowMs,
          endMs: null,
          durationSec: 0,
          source,
          reason: 'Terhubung & berjalan normal',
          rssi: reading?.rssi ?? null,
          failRatePct: sampleFailInfo?.failRatePct ?? null,
          active: true,
        };
        setHistoryEntries((prev) => {
          const base = closeActiveEntries(prev, 'offline', nowMs, { reason: 'Koneksi pulih kembali' });
          return upsertHistoryEntry(base, entry);
        });
        syncHistoryEntryToCloud(entry, true);
      }
      return;
    }
    if (tr.wasOffline === deviceOffline) return;
    tr.wasOffline = deviceOffline;

    if (deviceOffline) {
      const id = `off-${nowMs}`;
      const lastUp = tr.lastUptimeMs;
      tr.onlineId = null;
      tr.offlineId = id;
      const entry = {
        id,
        type: 'offline',
        startMs: nowMs,
        endMs: null,
        durationSec: 0,
        source,
        reason: 'Koneksi ke ESP32 terputus',
        rssi: reading?.rssi ?? null,
        failRatePct: sampleFailInfo?.failRatePct ?? null,
        active: true,
      };
      setHistoryEntries((prev) => {
        const base = closeActiveEntries(prev, 'online', nowMs, {
          reason: 'Sesi berakhir (koneksi terputus)',
          endUptimeMs: lastUp ?? null,
        });
        const closedOnline = base.find((e) => e.type === 'online' && e.endMs === nowMs);
        if (closedOnline) syncHistoryEntryToCloud(closedOnline, true);
        return upsertHistoryEntry(base, entry);
      });
      syncHistoryEntryToCloud(entry, true);
    } else {
      const id = `on-${nowMs}`;
      tr.offlineId = null;
      tr.onlineId = id;
      const entry = {
        id,
        type: 'online',
        startMs: nowMs,
        endMs: null,
        durationSec: 0,
        source,
        reason: 'Terhubung & berjalan normal',
        rssi: reading?.rssi ?? null,
        failRatePct: sampleFailInfo?.failRatePct ?? null,
        active: true,
      };
      setHistoryEntries((prev) => {
        const base = closeActiveEntries(prev, 'offline', nowMs, { reason: 'Koneksi pulih kembali' });
        const closedOffline = base.find((e) => e.type === 'offline' && e.endMs === nowMs);
        if (closedOffline) syncHistoryEntryToCloud(closedOffline, true);
        return upsertHistoryEntry(base, entry);
      });
      syncHistoryEntryToCloud(entry, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceOffline, usbConnected]);

  // Track live fill/drain sessions, ESP32 restarts, pump cycles, and alerts from real telemetry.
  useEffect(() => {
    if (!reading) return;
    const tr = histTrackRef.current;
    const nowMs = Date.now();
    const pct = water.filledPercent;

    // 1) Restart / boot detection
    const curBoot = reading.bootCount;
    const curUp = reading.uptimeMs;
    const bootIncreased = tr.lastBootCount != null && curBoot != null && curBoot > tr.lastBootCount;
    const uptimeDropped = tr.lastUptimeMs != null && curUp != null && curUp + 5000 < tr.lastUptimeMs;
    if (bootIncreased || uptimeDropped) {
      const rstEntry = {
        id: `rst-${nowMs}`,
        type: 'restart',
        startMs: nowMs,
        endMs: nowMs,
        durationSec: 0,
        reason: reading.resetReason || 'UNKNOWN',
        bootCount: curBoot ?? null,
        prevUptimeMs: tr.lastUptimeMs,
        active: false,
      };
      setHistoryEntries((prev) => upsertHistoryEntry(prev, rstEntry));
      syncHistoryEntryToCloud(rstEntry, true);
    }
    if (curBoot != null) tr.lastBootCount = curBoot;
    if (curUp != null) tr.lastUptimeMs = curUp;

    // 1b) Periodically attach latest RSSI & sample-fail ratio to active online session
    if (tr.onlineId && !deviceOffline && (reading.rssi != null || sampleFailInfo != null)) {
      const onlinePatch = {
        id: tr.onlineId,
        type: 'online',
        endMs: nowMs,
        rssi: reading.rssi ?? null,
        failRatePct: sampleFailInfo?.failRatePct ?? null,
        active: true,
      };
      setHistoryEntries((prev) => upsertHistoryEntry(prev, onlinePatch));
      syncHistoryEntryToCloud(onlinePatch, false);
    }

    // 2) Fill / drain session tracking
    const nextFlow = water.flow?.state || 'stabil';
    if (nextFlow === 'mengisi' || nextFlow === 'berkurang') {
      const entryType = nextFlow === 'mengisi' ? 'fill' : 'drain';
      if (tr.flowState !== nextFlow || !tr.flowId) {
        const prevType = tr.flowState === 'mengisi' ? 'fill' : tr.flowState === 'berkurang' ? 'drain' : null;
        const id = `${entryType}-${nowMs}`;
        tr.flowState = nextFlow;
        tr.flowId = id;
        const flowEntry = {
          id,
          type: entryType,
          startMs: nowMs,
          endMs: null,
          durationSec: 0,
          startPct: pct != null ? pct : null,
          endPct: pct != null ? pct : null,
          deltaLiters: water.flow.deltaLiters ?? 0,
          rateLMin: water.flow.rateLMin ?? 0,
          rateCmMin: water.flow.rateCmMin ?? 0,
          active: true,
        };
        setHistoryEntries((prev) => {
          const base = prevType ? closeActiveEntries(prev, prevType, nowMs) : prev;
          return upsertHistoryEntry(base, flowEntry);
        });
        syncHistoryEntryToCloud(flowEntry, true);
      } else {
        const activeId = tr.flowId;
        const flowPatch = {
          id: activeId,
          type: entryType,
          endMs: nowMs,
          endPct: pct != null ? pct : null,
          deltaLiters: water.flow.deltaLiters ?? 0,
          rateLMin: water.flow.rateLMin ?? 0,
          rateCmMin: water.flow.rateCmMin ?? 0,
          active: true,
        };
        setHistoryEntries((prev) => upsertHistoryEntry(prev, flowPatch));
        syncHistoryEntryToCloud(flowPatch, false);
      }
    } else if (tr.flowState !== 'stabil') {
      const prevType = tr.flowState === 'mengisi' ? 'fill' : 'drain';
      const closedId = tr.flowId;
      tr.flowState = 'stabil';
      tr.flowId = null;
      setHistoryEntries((prev) => {
        const next = closeActiveEntries(prev, prevType, nowMs, {
          endPct: pct != null ? pct : null,
        });
        const closed = closedId ? next.find((e) => e.id === closedId) : null;
        if (closed) syncHistoryEntryToCloud(closed, true);
        return next;
      });
    }

    // 3) Pump ON/OFF cycle tracking
    const isPumpOn = reading.relay1 === true;
    if (isPumpOn && !tr.pumpOn) {
      const id = `pump-${nowMs}`;
      tr.pumpOn = true;
      tr.pumpId = id;
      const pumpEntry = {
        id,
        type: 'pump',
        startMs: nowMs,
        endMs: null,
        durationSec: 0,
        mode: reading.relay1Mode || 'manual',
        startPct: pct != null ? pct : null,
        endPct: null,
        active: true,
      };
      setHistoryEntries((prev) => upsertHistoryEntry(prev, pumpEntry));
      syncHistoryEntryToCloud(pumpEntry, true);
    } else if (!isPumpOn && tr.pumpOn) {
      const closedPumpId = tr.pumpId;
      tr.pumpOn = false;
      tr.pumpId = null;
      setHistoryEntries((prev) => {
        const next = closeActiveEntries(prev, 'pump', nowMs, {
          endPct: pct != null ? pct : null,
        });
        const closed = closedPumpId ? next.find((e) => e.id === closedPumpId) : null;
        if (closed) syncHistoryEntryToCloud(closed, true);
        return next;
      });
    }

    // 4) Alert events
    const curAlert = reading.alertState || 'normal';
    if (curAlert !== 'normal' && curAlert !== tr.lastAlert) {
      const message =
        curAlert === 'bocor'
          ? 'Indikasi kebocoran / keran terbuka (>= 45 menit turun)'
          : curAlert === 'pompa-lama'
            ? 'Pengisian berlangsung lama (>= 60 menit belum penuh)'
            : 'Permukaan air melewati batas penuh (luber)';
      const alertEntry = {
        id: `alt-${nowMs}`,
        type: 'alert',
        startMs: nowMs,
        endMs: nowMs,
        durationSec: 0,
        alertKind: curAlert,
        message,
        levelPct: pct != null ? pct : null,
        active: false,
      };
      setHistoryEntries((prev) => upsertHistoryEntry(prev, alertEntry));
      syncHistoryEntryToCloud(alertEntry, true);
    }
    tr.lastAlert = curAlert;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading]);
  const status = levelStatus(water.filledPercent);
  const displayStatus = deviceOffline
    ? { label: 'Perangkat offline', tone: 'red' }
    : reading?.stale
      ? { label: 'Data basi — sensor bermasalah', tone: 'red' }
      : !targetInfo.countingWater && reading
        ? { label: targetInfo.badge, tone: targetInfo.tone === 'purple' ? 'orange' : targetInfo.tone }
        : targetInfo.kind === 'di-atas-penuh'
          ? { label: 'Air melampaui garis penuh', tone: 'orange' }
          : targetInfo.kind === 'dasar-toren'
            ? { label: 'Kosong (dasar wadah)', tone: 'orange' }
            : water.flow.state === 'mengisi'
              ? { label: 'Sedang mengisi ↑', tone: 'blue' }
              : water.flow.state === 'berkurang'
                ? { label: 'Air dipakai ↓', tone: 'orange' }
                : status;

  const formatVolume = (v) =>
    v == null
      ? '— L'
      : Math.abs(v) < 1
        ? `${Math.round(v * 1000)} ml`
        : `${v.toFixed(Math.abs(v) < 10 ? 1 : 0)} L`;
  const formatSignedVolume = (v) => {
    if (v == null || !Number.isFinite(v)) return '0 L';
    const sign = v > 0 ? '+' : v < 0 ? '-' : '';
    const abs = Math.abs(v);
    return abs < 1 ? `${sign}${Math.round(abs * 1000)} ml` : `${sign}${abs.toFixed(abs < 10 ? 1 : 0)} L`;
  };
  const effectiveCapacity = water.capacityLiters;
  const effectiveVolume = water.filledLiters;
  // Diameter toren diturunkan dari kapasitas efektif + bentang kalibrasi.
  const tankSpanCm = water.spanCm;
  const tankDiameterCm =
    effectiveCapacity > 0 && tankSpanCm > 1.5
      ? 2 * Math.sqrt((effectiveCapacity * 1000) / (Math.PI * tankSpanCm))
      : null;
  const activeDiameterCm = customDiameterCm ?? activePreset?.diameterCm ?? tankDiameterCm ?? null;
  const diameterSourceLabel =
    customDiameterCm != null
      ? 'manual'
      : activePreset?.diameterCm != null
        ? 'preset'
        : tankDiameterCm != null
          ? 'estimasi'
          : '—';
  // Input kalibrasi selalu mengikuti angka aktif (device/preset): user tinggal
  // klik angka yang tampil (mis. 12) lalu edit dan tekan Set.
  useEffect(() => {
    setEmptyCmDraft(draftCmText(water.emptyCm));
    setFullCmDraft(draftCmText(water.fullCm));
  }, [water.emptyCm, water.fullCm]);
  useEffect(() => {
    setCapDraft(draftLitersText(effectiveCapacity));
  }, [effectiveCapacity]);
  useEffect(() => {
    setDiameterDraft(customDiameterCm != null ? draftCmText(customDiameterCm) : '');
  }, [customDiameterCm]);
  useEffect(() => {
    setRefTempDraft(draftCmText(refTempSetting));
  }, [refTempSetting]);
  useEffect(() => {
    if (reading?.relayLowPct != null) setRelayLowDraft(String(Math.round(reading.relayLowPct)));
    if (reading?.relayHighPct != null) setRelayHighDraft(String(Math.round(reading.relayHighPct)));
  }, [reading?.relayLowPct, reading?.relayHighPct]);
  const goDashboard = () => {
    navigate(VIEW_DASHBOARD);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.getElementById('ringkasan')?.scrollIntoView({ behavior: 'auto' });
    }));
  };
  // Sheet OTA hanya dirender di cabang dashboard; dari halaman log, buka
  // sheet lalu pindah ke dashboard agar sheet langsung terlihat.
  const openOtaFromLogPage = () => {
    openOtaSheet();
    goDashboard();
  };
  // Preload chunk halaman 3D saat idle agar pindah tab instan (hanya bila WebGL2 ada).
  useEffect(() => {
    if (!WEBGL2_OK) return undefined;
    const id = setTimeout(() => {
      import('./pages/Tank3DPage.jsx').catch(() => {});
      import('./pages/UltrasonicTestPage.jsx').catch(() => {});
    }, 2500);
    return () => clearTimeout(id);
  }, []);
  const heroValue =
    heroUnit === 'cm'
      ? water.filledCm != null
        ? `${water.filledCm.toFixed(1)} cm`
        : '-- cm'
      : heroUnit === 'L'
        ? effectiveVolume != null
          ? formatVolume(effectiveVolume)
          : '-- L'
        : water.filledPercent != null
          ? `${water.filledPercent.toFixed(1)}%`
          : '--%';
  const chartStats = visibleHistory.length
    ? {
        min: Math.min(...visibleHistory.map((p) => p.level)),
        max: Math.max(...visibleHistory.map((p) => p.level)),
        avg: visibleHistory.reduce((s, p) => s + p.level, 0) / visibleHistory.length,
      }
    : null;
  const exportCsv = () => {
    const rows = [['waktu', 'level_percent'], ...visibleHistory.map((p) => [new Date(p.t).toISOString(), p.level.toFixed(1)])];
    const blob = new Blob([rows.map((r) => r.join(',')).join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'toren-level-history.csv';
    a.click();
    URL.revokeObjectURL(url);
  };
  const openCapacityEditor = () => {
    setCapDraft(draftLitersText(effectiveCapacity));
    document.getElementById('kalibrasi')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Titik kalibrasi level dari meteran: firmware menerima `cal empty <cm>` /
  // `cal full <cm>` sehingga toren tidak perlu dikuras/diisi untuk kalibrasi.
  const sendCalNumeric = (which) => {
    const raw = which === 'empty' ? emptyCmDraft : fullCmDraft;
    const v = parseFloat(raw);
    const inRange = which === 'empty' ? v >= 4.5 && v <= 400 : v >= 2 && v <= 395;
    if (!Number.isFinite(v) || !inRange) {
      setPopup({
        tone: 'warn',
        title: 'Jarak tidak valid',
        message:
          which === 'empty'
            ? 'Isi jarak kosong (sensor ke dasar wadah/toren) 4,5–400 cm sesuai meteran.'
            : 'Isi jarak penuh (sensor ke garis air penuh) 2–395 cm sesuai meteran.',
      });
      return;
    }
    if (!hasDeviceTransport()) {
      // Belum tersambung: kembalikan input ke nilai aktif, jangan pura-pura tersimpan.
      setEmptyCmDraft(draftCmText(water.emptyCm));
      setFullCmDraft(draftCmText(water.fullCm));
      setPopup({
        tone: 'warn',
        title: 'Perangkat belum terhubung',
        message:
          'Titik kalibrasi disimpan di ESP32 lewat USB atau MQTT. Hubungkan perangkat dulu, lalu tekan Set lagi.',
      });
      return;
    }
    deviceCommand(
      which === 'empty' ? 'Atur titik kosong (meteran)' : 'Atur titik penuh (meteran)',
      `cal ${which} ${v}`,
    );
  };

  const sendRelayThresholds = () => {
    const lo = parseFloat(relayLowDraft);
    const hi = parseFloat(relayHighDraft);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 0 || hi > 100 || hi - lo < 5) {
      setPopup({
        tone: 'warn',
        title: 'Ambang pompa tidak valid',
        message:
          'Isi batas nyala 0–95% dan batas mati 5–100% dengan selisih minimal 5% (contoh: 20% dan 90%).',
      });
      return;
    }
    if (!hasDeviceTransport()) {
      setRelayLowDraft(String(Math.round(reading?.relayLowPct ?? 20)));
      setRelayHighDraft(String(Math.round(reading?.relayHighPct ?? 90)));
      setPopup({
        tone: 'warn',
        title: 'Perangkat belum terhubung',
        message:
          'Ambang pompa otomatis disimpan di ESP32 lewat USB atau MQTT. Hubungkan perangkat dulu, lalu tekan Set lagi.',
      });
      return;
    }
    const loInt = Math.round(lo);
    const hiInt = Math.round(hi);
    deviceCommand(
      `Ambang pompa Auto (${loInt}%–${hiInt}%)`,
      `relay thresholds ${loInt} ${hiInt}`,
    );
  };

  const applyPreset = (preset) => {
    if (!hasDeviceTransport()) {
      // Nilai aktif tetap ditampilkan apa adanya sampai perangkat tersambung.
      setEmptyCmDraft(draftCmText(water.emptyCm));
      setFullCmDraft(draftCmText(water.fullCm));
      setCapDraft(draftLitersText(effectiveCapacity));
      setPopup({
        tone: 'warn',
        title: 'Perangkat belum terhubung',
        message:
          'Preset toren disimpan ke ESP32 lewat USB atau MQTT. Hubungkan perangkat dulu, atau isi angka Kosong/Penuh/Kapasitas wadah manual.',
      });
      return;
    }
    // Device menyimpan preset (termasuk kapasitas) di NVS lalu mengirim
    // telemetri baru; input mengikuti nilai aktif saat telemetri masuk.
    setLocalCapacity(0);
    lsSet('toren-capacity', '0');
    setCustomDiameterCm(null);
    lsSet('toren-diameter', '');
    syncSettingsToCloud({
      customDiameterCm: null,
      localCapacityLiters: null,
      selectedPresetId: preset.id,
    });
    deviceCommand(
      `Preset ${preset.label}`,
      `cal preset ${preset.emptyCm} ${preset.fullCm} ${preset.liters}`,
    );
  };

  const commitCapacity = (raw) => {
    const text = String(raw).trim();
    if (text === '') {
      setLocalCapacity(0);
      lsSet('toren-capacity', '0');
      syncSettingsToCloud({ localCapacityLiters: null });
      if (usbConnected || connection === 'connected') {
        deviceCommand('Reset kapasitas ke otomatis', 'tank reset');
      }
      return;
    }
    const v = Number(text);
    if (!Number.isFinite(v) || v <= 0 || v > 100000) {
      setPopup({
        tone: 'warn',
        title: 'Kapasitas tidak valid',
        message: 'Isi kapasitas antara 0,1 sampai 100.000 liter, atau kosongkan untuk estimasi otomatis.',
      });
      return;
    }
    const rounded = Math.round(v * 100) / 100;
    if (usbConnected || connection === 'connected') {
      setLocalCapacity(0);
      lsSet('toren-capacity', '0');
      syncSettingsToCloud({ localCapacityLiters: rounded });
      deviceCommand('Simpan kapasitas ke ESP32', `tank ${rounded}`);
    } else {
      setLocalCapacity(rounded);
      lsSet('toren-capacity', String(rounded));
      syncSettingsToCloud({ localCapacityLiters: rounded });
      setPopup({
        tone: 'info',
        title: 'Kapasitas lokal disimpan',
        message: `Kapasitas diset ${formatVolume(rounded)} di browser ini (hubungkan ESP32 untuk menyimpan permanen ke alat).`,
      });
    }
  };

  const commitDiameter = (raw) => {
    const text = String(raw).trim();
    if (text === '') {
      setCustomDiameterCm(null);
      lsSet('toren-diameter', '');
      syncSettingsToCloud({ customDiameterCm: null });
      return;
    }
    const v = Number(text);
    if (!Number.isFinite(v) || v < 4 || v > 400) {
      setPopup({
        tone: 'warn',
        title: 'Diameter tidak valid',
        message: 'Isi diameter tangki antara 4 sampai 400 cm, atau kosongkan untuk mengikuti preset / estimasi otomatis.',
      });
      return;
    }
    const rounded = Math.round(v * 10) / 10;
    setCustomDiameterCm(rounded);
    lsSet('toren-diameter', String(rounded));
    syncSettingsToCloud({ customDiameterCm: rounded });
    if (usbConnected || connection === 'connected') {
      deviceCommand('Set diameter tangki', `tank auto ${rounded}`);
    }
  };

  const commitRefTemp = (raw) => {
    const text = String(raw).trim();
    if (text === '') {
      setRefTempSetting(28);
      lsSet('toren-ref-temp', '28');
      syncSettingsToCloud({ refTempC: 28 });
      return;
    }
    const v = Number(text);
    if (!Number.isFinite(v) || v < 0 || v > 60) {
      setPopup({
        tone: 'warn',
        title: 'Suhu acuan tidak valid',
        message: 'Isi suhu udara acuan antara 0 sampai 60 °C (umumnya 25–35 °C di Indonesia).',
      });
      return;
    }
    const rounded = Math.round(v * 10) / 10;
    setRefTempSetting(rounded);
    lsSet('toren-ref-temp', String(rounded));
    syncSettingsToCloud({ refTempC: rounded });
  };

  const formatUptime = (ms) => {
    if (ms == null) return '—';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}h ${h}j ${m}m`;
    if (h > 0) return `${h}j ${m}m ${sec}d`;
    if (m > 0) return `${m}m ${sec}d`;
    return `${sec} dtk`;
  };
  const electricText =
    reading?.vinMv != null || reading?.vbatMv != null || reading?.chipTempC != null
      ? [
          reading.vinMv != null
            ? `${(reading.vinMv / 1000).toFixed(2)} V`
            : reading.vbatMv != null
              ? `bat ${(reading.vbatMv / 1000).toFixed(2)} V`
              : null,
          reading.chipTempC != null ? `${reading.chipTempC.toFixed(1)}°C` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : '—';
  const bootText =
    reading?.bootCount != null
      ? `#${reading.bootCount}${reading.brownoutCount ? ` · BO ${reading.brownoutCount}` : ''}${reading.wdtCount ? ` · WDT ${reading.wdtCount}` : ''}`
      : '—';

  const otaLogs = logs.filter(
    (l) =>
      (!otaStartedAt || l.receivedAt.getTime() >= otaStartedAt) &&
      ['OTA', 'CMD', 'MQTT', 'WIFI'].includes(l.tag),
  );
  const otaDownloadPct = (() => {
    let pct = 0;
    for (const l of otaLogs) {
      const m = l.message.match(/Progres\s+(\d+)%/i);
      if (m) pct = Math.max(pct, Number(m[1]));
    }
    return pct;
  })();
  const otaSuccess = otaLogs.some((l) => /tertulis utuh|Restart ke versi baru|Sudah versi terbaru/i.test(l.message));
  const otaFailureLog = [...otaLogs].reverse().find(
    (l) =>
      (l.level === 'WARN' || l.level === 'ERROR') &&
      /gagal|tidak lengkap|tidak ditemukan|tidak dikenali|tidak diketahui|tidak terkirim|tidak dikirim|HTTP \d|begin gagal|write gagal|end gagal|Lewati cek OTA|heap kontigu|kosong\/terlalu besar|tidak ada di rilis|WiFi belum terhubung/i.test(
        l.message,
      ),
  );
  const otaLastActivityAt = otaLogs.length ? Math.max(...otaLogs.map((l) => l.receivedAt.getTime())) : otaStartedAt;
  const otaTimedOut =
    otaProgressOpen && !otaSuccess && !otaFailureLog && otaStartedAt > 0 && clockNow.getTime() - otaLastActivityAt > 60000;
  const otaStatus = otaSuccess
    ? 'berhasil'
    : otaFailureLog
      ? 'gagal'
      : otaTimedOut
        ? 'timeout'
        : 'berlangsung';
  const otaHas = (re) => otaLogs.some((l) => re.test(l.message));
  const otaSteps = [
    { label: 'Periksa rilis', done: otaHas(/Memeriksa|Pemeriksaan|Update tersedia|versi terbaru/i) },
    { label: 'Unduh firmware', done: otaDownloadPct >= 100 },
    { label: 'Tulis partisi OTA', done: otaHas(/tertulis utuh/i) },
    { label: 'Restart ke versi baru', done: otaSuccess },
  ];
  const otaPercent = otaSuccess
    ? 100
    : otaDownloadPct > 0
      ? Math.round(20 + otaDownloadPct * 0.65)
      : otaHas(/Update tersedia|Mengunduh|menulis ke partisi/i)
        ? 25
        : otaHas(/Memeriksa/i)
          ? 10
          : 5;
  const otaChartPoints = (() => {
    const pts = [];
    let running = otaStartedAt ? 5 : 0;
    if (otaStartedAt) pts.push({ t: otaStartedAt, pct: 5 });
    for (const l of otaLogs) {
      const m = l.message.match(/Progres\s+(\d+)%/i);
      let p = running;
      if (m) p = Math.max(p, Math.round(20 + Number(m[1]) * 0.65));
      else if (/tertulis utuh|Restart ke versi baru/i.test(l.message)) p = 100;
      else if (/Mengunduh|menulis ke partisi|Update tersedia/i.test(l.message)) p = Math.max(p, 25);
      else if (/Memeriksa/i.test(l.message)) p = Math.max(p, 10);
      if (p !== running) {
        running = p;
        pts.push({ t: l.receivedAt.getTime(), pct: p });
      }
    }
    return pts;
  })();
  const otaCause = otaSuccess
    ? 'Firmware baru tertulis utuh dan perangkat restart ke versi baru. Log boot versi baru akan muncul di panel Log Serial.'
    : otaFailureLog
      ? otaFailureLog.message
      : otaTimedOut
        ? 'Tidak ada log OTA dari perangkat selama 60 detik. Penyebab umum: broker MQTT belum terhubung, topik perintah salah, atau perangkat offline.'
        : 'Menunggu log OTA dari perangkat…';

  const devicePillState = usbConnected ? 'online' : connection !== 'connected' ? 'offline' : deviceStatus;
  const connLabel = usbConnected
    ? 'USB Terhubung'
    : connection === 'connected' && deviceStatus !== 'offline'
      ? 'Terhubung'
      : connection === 'connecting'
        ? 'Menghubungkan…'
        : 'Offline';
  const connClass = usbConnected || (connection === 'connected' && deviceStatus !== 'offline')
    ? 'connected'
    : connection === 'connecting'
      ? 'connecting'
      : 'disconnected';

  const fmt = (v, suffix = '') => (v == null ? '—' : `${v.toFixed(1)} ${suffix}`.trim());

  return (
    <div className="app-shell">
      {view === VIEW_DASHBOARD && (
        <a className="skip-link" href="#konten">Lewati ke konten utama</a>
      )}
      <header className="navbar">
        <div className="nav-left">
          {/* Lampu traffic-light macOS dihapus dari navbar. */}
          <div className="brand">
            <div className="brand-icon">{Icons.droplet}</div>
            <div className="brand-text">
              <div className="brand-title">Level Toren</div>
              <div className="brand-subtitle">ESP32 · HC-SR04</div>
            </div>
          </div>
        </div>

        <nav className="nav-links" aria-label="Navigasi halaman">
          <a href="#ringkasan" className={`nav-link${view === VIEW_DASHBOARD ? ' active' : ''}`} aria-current={view === VIEW_DASHBOARD ? 'page' : undefined}>{Icons.gauge}<span>Ringkasan</span></a>
          <a href="#/histori" className={`nav-link${view === VIEW_HISTORY ? ' active' : ''}`} aria-current={view === VIEW_HISTORY ? 'page' : undefined}>{Icons.history}<span>Histori</span></a>
          <a href="#/log" className={`nav-link${view === VIEW_LOG ? ' active' : ''}`} aria-current={view === VIEW_LOG ? 'page' : undefined}>{Icons.terminal}<span>Log Serial</span></a>
          <a href="#/3d" className={`nav-link${view === VIEW_TANK3D ? ' active' : ''}`} aria-current={view === VIEW_TANK3D ? 'page' : undefined}>{Icons.droplet}<span>Tangki 3D</span></a>
          <a href="#/ultrasonic" className={`nav-link${view === VIEW_ULTRASONIC ? ' active' : ''}`} aria-current={view === VIEW_ULTRASONIC ? 'page' : undefined}>{Icons.waves}<span>Uji Ultrasonik</span></a>
        </nav>

        <div className="nav-right">
          <span className="nav-topic mono-sm">{MQTT_TOPIC}</span>
          <span className="nav-clock mono-sm" aria-label="Jam lokal">
            {clockNow.toLocaleTimeString('id-ID')}
          </span>
          {MQTT_WS_URL && (
            <div className={`status-pill device-${devicePillState}`} role="status" title="Status perangkat (LWT)">
              <span className="status-dot" />
              {devicePillState === 'online' ? 'Perangkat online' : devicePillState === 'offline' ? 'Perangkat offline' : 'Perangkat ?'}
            </div>
          )}
          <button
            type="button"
            hidden={!isFirebaseConfigured}
            className={`pill-btn small cloud-sync-btn${cloudUser ? ' is-cloud-on' : ''}`}
            onClick={cloudUser ? handleCloudSignOut : handleCloudSignIn}
            disabled={cloudSyncing}
            title={
              cloudUser
                ? `Cloud aktif (${cloudUser.email}) — klik untuk keluar`
                : 'Masuk dengan Google untuk sinkronisasi pengaturan & histori ke Firebase'
            }
          >
            {Icons.cloud}
            <span className="cloud-sync-label">
              {cloudSyncing ? 'Sinkron…' : cloudUser ? 'Cloud Aktif' : 'Cloud'}
            </span>
          </button>
          <button
            type="button"
            className={`icon-btn${notifyEnabled ? ' active' : ''}`}
            onClick={toggleNotifications}
            title={notifyEnabled ? 'Notifikasi peringatan aktif' : 'Aktifkan notifikasi peringatan'}
            aria-label="Toggle notifikasi"
          >
            {Icons.bell}
          </button>
          <button type="button" className="icon-btn" onClick={toggleTheme} title="Tema: sistem / terang / gelap" aria-label="Ganti tema">
            {themeMode === 'dark' ? Icons.sun : Icons.moon}
          </button>
          <button type="button" className="icon-btn" onClick={toggleFullscreen} title="Layar penuh" aria-label="Layar penuh">
            {Icons.expand}
          </button>
          <span className={`env-badge ${APP_ENV_LABEL.toLowerCase()}${deviceOffline ? ' is-offline' : ''}`} title={IS_DEV_SERVER ? 'Development — localhost (USB/MQTT nyata, tanpa simulasi)' : 'Production'}>
            {APP_ENV_LABEL}
          </span>
          {!IS_DEV_SERVER && (
            <a
              className="apk-btn"
              href={APK_DOWNLOAD_URL}
              title="Unduh aplikasi Android (.apk langsung, tanpa ZIP)"
            >
              {Icons.download}
              <span className="apk-btn-label">APK</span>
            </a>
          )}
          <div className={`status-pill ${connClass}${connLabel.length > 7 ? ' pill-long' : ''}`} role="status">
            <span className="status-dot" />
            {connLabel}
          </div>
        </div>
        {view === VIEW_DASHBOARD && <h1 className="sr-only">Level Air Toren</h1>}
      </header>

      {isPageView(view) ? (
        <>
          {view === VIEW_HISTORY ? (
            <Tank3DErrorBoundary
              key="history"
              fallback={
                <div className="secondary-text">
                  Halaman histori gagal dimuat. <button type="button" className="pill-btn small" onClick={() => window.location.reload()}>Muat ulang</button>
                </div>
              }
            >
              <Suspense fallback={<div className="secondary-text">Memuat histori…</div>}>
                <HistoryPage
                  entries={historyEntries}
                  onClearHistory={handleClearHistory}
                  onBack={goDashboard}
                  envLabel={APP_ENV_LABEL}
                  envOffline={deviceOffline}
                  deviceOffline={deviceOffline}
                  deviceUptimeMs={deviceOffline ? null : (reading?.uptimeMs ?? null)}
                  deviceBootCount={deviceOffline ? null : (reading?.bootCount ?? null)}
                  cloudUser={cloudUser}
                  cloudSyncing={cloudSyncing}
                  cloudEnabled={isFirebaseConfigured}
                  onCloudSignIn={handleCloudSignIn}
                  onCloudSignOut={handleCloudSignOut}
                  clockNowMs={clockNow.getTime()}
                />
              </Suspense>
            </Tank3DErrorBoundary>
          ) : view === VIEW_LOG ? (
            <Tank3DErrorBoundary
              key="log"
              fallback={
                <div className="secondary-text">
                  Halaman log gagal dimuat. <button type="button" className="pill-btn small" onClick={() => window.location.reload()}>Muat ulang</button>
                </div>
              }
            >
            <Suspense fallback={<div className="secondary-text">Memuat log serial…</div>}>
              <LogPage
                logs={logs}
                mqttLogTopic={MQTT_LOG_TOPIC}
                usbSupported={USB_SUPPORTED}
                isDevServer={IS_DEV_SERVER}
                usbConnected={usbConnected}
                bridgeLink={bridgeLink}
                onConnectUsb={connectUsb}
                onDisconnectUsb={disconnectUsb}
                onCommand={deviceCommand}
                onOpenOta={openOtaFromLogPage}
                onPausedChange={handleLogPausedChange}
                onClearLogs={() => setLogs([])}
                onBack={goDashboard}
                envLabel={APP_ENV_LABEL}
                envOffline={deviceOffline}
              />
            </Suspense>
            </Tank3DErrorBoundary>
          ) : view === VIEW_TANK3D ? (
            WEBGL2_OK ? (
              <Tank3DErrorBoundary
                key="tank3d"
                fallback={
                  <div className="secondary-text">
                    Halaman 3D gagal dimuat. Dashboard tetap berfungsi.{' '}
                    <button type="button" className="pill-btn small" onClick={() => window.location.reload()}>
                      Muat ulang
                    </button>
                  </div>
                }
              >
                <Suspense fallback={<div className="secondary-text">Memuat visualisasi 3D…</div>}>
                  <Tank3DPage
                    levelPercent={water.filledPercent}
                    distanceCm={reading?.distanceCm ?? null}
                    measuredCm={targetInfo.measuredCm}
                    sensorView={reading?.sensorView ?? null}
                    sensorEmptyCm={water.emptyCm}
                    sensorFullCm={water.fullCm}
                    valid={reading ? reading.valid : undefined}
                    stale={reading?.stale ?? false}
                    quality={reading?.quality ?? null}
                    volumeLiter={water.filledLiters}
                    remainingLiter={water.unfilledLiters}
                    tankCapacityLiters={effectiveCapacity || null}
                    diameterCm={activeDiameterCm}
                    autoRotate={true}
                    onBack={goDashboard}
                    envLabel={APP_ENV_LABEL}
                    envOffline={deviceOffline}
                  />
                </Suspense>
              </Tank3DErrorBoundary>
            ) : (
              <main className="tp-page">
                <NoWebGLCard levelPercent={reading?.levelPercent ?? null} distanceCm={reading?.distanceCm ?? null} />
              </main>
            )
          ) : WEBGL2_OK ? (
            <Tank3DErrorBoundary
              key="ultrasonic"
              fallback={
                <div className="secondary-text">
                  Halaman uji ultrasonik gagal dimuat. Dashboard tetap berfungsi.{' '}
                  <button type="button" className="pill-btn small" onClick={() => window.location.reload()}>
                    Muat ulang
                  </button>
                </div>
              }
            >
              <Suspense fallback={<div className="secondary-text">Memuat bench ultrasonik…</div>}>
                <UltrasonicTestPage
                  distanceCm={reading?.distanceCm ?? null}
                  measuredCm={targetInfo.measuredCm}
                  sensorView={reading?.sensorView ?? null}
                  levelPercent={water.filledPercent}
                  sensorEmptyCm={water.emptyCm}
                  sensorFullCm={water.fullCm}
                  valid={reading ? reading.valid : undefined}
                  stale={reading?.stale ?? false}
                  quality={reading?.quality ?? null}
                  volumeLiter={water.filledLiters}
                  remainingLiter={water.unfilledLiters}
                  tankCapacityLiters={effectiveCapacity || null}
                  diameterCm={activeDiameterCm}
                  tempC={reading?.tempC ?? null}
                  envOffline={deviceOffline}
                  onBack={goDashboard}
                  envLabel={APP_ENV_LABEL}
                />
              </Suspense>
            </Tank3DErrorBoundary>
          ) : (
            <main className="tp-page">
              <NoWebGLCard levelPercent={reading?.levelPercent ?? null} distanceCm={reading?.distanceCm ?? null} />
            </main>
          )}
        </>
      ) : (
      <main className="main" id="konten" tabIndex={-1}>

        <section id="ringkasan" className="hero-grid" aria-label="Ringkasan level">
          <div className="card level-card">
            {(() => {
              const pumpLow = clamp(Number.isFinite(reading?.relayLowPct) ? reading.relayLowPct : 20, 0, 95);
              const pumpHigh = clamp(Number.isFinite(reading?.relayHighPct) ? reading.relayHighPct : 90, 5, 100);
              const hasDaily = reading?.todayFilledLiter != null || reading?.todayUsedLiter != null;
              const altUnits = [
                heroUnit !== '%' && (water.filledPercent != null ? `${water.filledPercent.toFixed(1)}%` : '—%'),
                heroUnit !== 'cm' && (water.filledCm != null ? `${water.filledCm.toFixed(1)} cm` : '— cm'),
                heroUnit !== 'L' && (effectiveVolume != null ? formatVolume(effectiveVolume) : '— L'),
              ].filter(Boolean);
              const fillPct = water.filledPercent != null ? clamp(water.filledPercent, 0, 100) : 0;
              const unfilledPct = water.unfilledPercent != null ? clamp(water.unfilledPercent, 0, 100) : 0;
              const sourceLabel = usbConnected
                ? 'USB Serial'
                : connection === 'connected' && deviceStatus !== 'offline'
                  ? 'MQTT Cloud'
                  : 'Offline';
              const refTemp = effectiveRefTemp;
              const isLiveTemp = reading?.tempC != null;
              return (
                <>
                  <div className="level-top-row">
                    <div className="level-top-left">
                      <span className="eyebrow">Level Air</span>
                      <span className="level-source-tag">{sourceLabel}</span>
                    </div>
                    <div className="segmented unit-seg" role="tablist" aria-label="Satuan tampilan utama">
                      {['%', 'cm', 'L'].map((u) => (
                        <button
                          key={u}
                          type="button"
                          role="tab"
                          aria-selected={heroUnit === u}
                          className={heroUnit === u ? 'selected' : ''}
                          onClick={() => setHeroUnit(u)}
                        >
                          {u}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="level-hero-row">
                    <div className="level-hero-main">
                      <div className="large-percent">{heroValue}</div>
                      <div className="level-alt-units" aria-label="Konversi satuan lain">
                        {altUnits.map((val, idx) => (
                          <span key={idx} className="level-alt-pill">{val}</span>
                        ))}
                      </div>
                    </div>

                    <div className="level-daily-box" aria-label="Ringkasan pemakaian hari ini">
                      <div className="level-daily-item">
                        <span className="level-daily-label">Diisi hari ini</span>
                        <span className={`level-daily-val${hasDaily ? ' is-fill' : ''}`}>
                          {reading?.todayFilledLiter != null ? `+${formatVolume(reading.todayFilledLiter)}` : '—'}
                        </span>
                      </div>
                      <span className="level-daily-divider" aria-hidden="true" />
                      <div className="level-daily-item">
                        <span className="level-daily-label">Dipakai hari ini</span>
                        <span className={`level-daily-val${hasDaily ? ' is-use' : ''}`}>
                          {reading?.todayUsedLiter != null ? `-${formatVolume(reading.todayUsedLiter)}` : '—'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="level-meta">
                    <span className={`chip ${displayStatus.tone}`}>
                      {(displayStatus.tone === 'red' || displayStatus.tone === 'orange') && (
                        <span className="chip-dot" aria-hidden="true" />
                      )}
                      {displayStatus.label}
                    </span>
                    <span className="secondary-text">
                      {receivedAt
                        ? `Diperbarui ${receivedAt.toLocaleTimeString('id-ID')}`
                        : 'Menunggu data dari sensor…'}
                    </span>
                    <span className="level-thresh-summary">
                      <span className="level-thresh-dot is-low" aria-hidden="true" />
                      ON ≤{Math.round(pumpLow)}%
                      <span className="level-thresh-sep" aria-hidden="true">·</span>
                      <span className="level-thresh-dot is-high" aria-hidden="true" />
                      OFF ≥{Math.round(pumpHigh)}%
                    </span>
                  </div>

                  <div className="level-fill-wrap">
                    <div className="level-fill" aria-hidden="true">
                      <div
                        className={`level-fill-bar tone-${displayStatus.tone}${reading?.stale ? ' is-stale' : ''}`}
                        style={{ width: `${fillPct}%` }}
                      />
                      <span
                        className="level-fill-marker is-low"
                        style={{ left: `${pumpLow}%` }}
                        title={`Pompa nyala ≤ ${Math.round(pumpLow)}%`}
                      />
                      <span
                        className="level-fill-marker is-high"
                        style={{ left: `${pumpHigh}%` }}
                        title={`Pompa mati ≥ ${Math.round(pumpHigh)}%`}
                      />
                    </div>
                    <div className="level-ticks" aria-hidden="true">
                      <span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span>
                    </div>
                  </div>

                  {reading?.alertState && reading.alertState !== 'normal' && (
                    <div className="target-banner tone-red" role="alert">
                      <div className="target-banner-main">
                        <span className="target-banner-badge">
                          {reading.alertState === 'bocor'
                            ? 'Peringatan: Indikasi Kebocoran / Keran Terbuka'
                            : reading.alertState === 'pompa-lama'
                              ? 'Peringatan: Pengisian Berlangsung Lama'
                              : 'Peringatan: Air Melampaui Batas Penuh (Luber)'}
                        </span>
                        <span className="target-banner-desc">
                          {reading.alertState === 'bocor'
                            ? 'Permukaan air turun terus selama >= 45 menit tanpa berhenti — periksa keran atau pipa.'
                            : reading.alertState === 'pompa-lama'
                              ? 'Air mengisi >= 60 menit namun belum penuh — periksa pompa atau debit sumber air.'
                              : 'Permukaan air melewati celah aman sensor di tutup atas.'}
                        </span>
                      </div>
                    </div>
                  )}

                  <div className={`target-banner tone-${targetInfo.tone}`} role="status">
                    <div className="target-banner-main">
                      <span className="target-banner-badge">{targetInfo.badge}</span>
                      <span className="target-banner-desc">{targetInfo.description}</span>
                    </div>
                    {targetInfo.canForceWaterLock && (
                      <button
                        type="button"
                        className="pill-btn small"
                        onClick={() => deviceCommand('Kunci target sebagai air', 'target lock')}
                        title="Klik bila sensor sebenarnya sudah dipasang menghadap permukaan air tenang"
                      >
                        Ini permukaan air
                      </button>
                    )}
                  </div>

                  <div className="water-auto-grid" aria-label="Perhitungan air otomatis">
                    <div className="water-tile">
                      <span className="water-tile-label">Air Terisi</span>
                      <span className="water-tile-value">
                        {water.filledLiters != null ? formatVolume(water.filledLiters) : '—'}
                      </span>
                      <div className="water-mini-bar" aria-hidden="true">
                        <div className="water-mini-fill is-filled" style={{ width: `${fillPct}%` }} />
                      </div>
                      <span className="water-tile-note">
                        {water.filledPercent != null
                          ? `${water.filledPercent.toFixed(1)}% · tinggi ${water.filledCm?.toFixed(1) ?? '0.0'} cm`
                          : water.lastWaterPercent != null
                            ? `Terakhir terkunci ${water.lastWaterPercent.toFixed(1)}% (${formatVolume(water.lastWaterLiters)})`
                            : 'Menunggu target air'}
                      </span>
                    </div>

                    <div className="water-tile">
                      <span className="water-tile-label">Belum Terisi</span>
                      <span className="water-tile-value">
                        {water.unfilledLiters != null ? formatVolume(water.unfilledLiters) : '—'}
                      </span>
                      <div className="water-mini-bar" aria-hidden="true">
                        <div className="water-mini-fill is-empty" style={{ width: `${unfilledPct}%` }} />
                      </div>
                      <span className="water-tile-note">
                        {water.unfilledPercent != null
                          ? `${water.unfilledPercent.toFixed(1)}% kosong · kurang ${water.unfilledCm?.toFixed(1) ?? '0.0'} cm`
                          : `Kapasitas ${formatVolume(effectiveCapacity)} (${water.capacitySource})`}
                      </span>
                    </div>

                    <div className={`water-tile flow-${water.flow.state}`}>
                      <span className="water-tile-label">
                        {water.flow.state === 'mengisi'
                          ? 'Sedang Mengisi ↑'
                          : water.flow.state === 'berkurang'
                            ? 'Sedang Berkurang ↓'
                            : 'Perubahan / Pengisian'}
                      </span>
                      <span className="water-tile-value">
                        {water.flow.state === 'mengisi'
                          ? `Naik +${Math.abs(water.flow.deltaCm).toFixed(1)} cm`
                          : water.flow.state === 'berkurang'
                            ? `Turun -${Math.abs(water.flow.deltaCm).toFixed(1)} cm`
                            : Math.abs(water.flow.deltaCm) >= 0.3
                              ? `${water.flow.deltaCm >= 0 ? 'Naik +' : 'Turun -'}${Math.abs(water.flow.deltaCm).toFixed(1)} cm`
                              : 'Stabil (0 cm)'}
                      </span>
                      <span className="water-tile-note">
                        {water.flow.state === 'mengisi' ? (
                          <>
                            <b>{formatSignedVolume(Math.abs(water.flow.deltaLiters))}</b> (+{Math.abs(water.flow.deltaPct).toFixed(1)}%) ·{' '}
                            +{water.flow.rateCmMin.toFixed(1)} cm/mnt ({formatSignedVolume(water.flow.rateLMin)}/mnt)
                            {water.flow.etaSec != null ? ` · penuh ~${formatDurationId(water.flow.etaSec)}` : ''}
                          </>
                        ) : water.flow.state === 'berkurang' ? (
                          <>
                            <b>{formatSignedVolume(-Math.abs(water.flow.deltaLiters))}</b> (-{Math.abs(water.flow.deltaPct).toFixed(1)}%) ·{' '}
                            {water.flow.rateCmMin.toFixed(1)} cm/mnt ({formatSignedVolume(water.flow.rateLMin)}/mnt)
                          </>
                        ) : Math.abs(water.flow.deltaCm) >= 0.3 ? (
                          <>
                            Sesi terakhir {formatSignedVolume(water.flow.deltaLiters)} ({water.flow.deltaPct >= 0 ? '+' : ''}
                            {water.flow.deltaPct.toFixed(1)}%)
                          </>
                        ) : (
                          'Otomatis menghitung kenaikan saat air diisi'
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="level-telemetry-strip" aria-label="Telemetri sensor">
                    <div className="level-tele-quality">
                      <span className="level-tele-label">Kualitas pantulan</span>
                      <div className="quality-meter" aria-hidden="true">
                        <div style={{ width: `${reading?.qualityScore ?? 0}%` }} />
                      </div>
                      <span className="quality-score">
                        {reading?.qualityScore != null ? `${reading.quality} (${reading.qualityScore})` : '—'}
                      </span>
                    </div>

                    <div className="level-tele-chips">
                      <span className="level-tele-chip">
                        Gelombang <b>{reading?.spreadCm != null ? `±${reading.spreadCm.toFixed(1)} cm` : '—'}</b>
                      </span>
                      <span className="level-tele-chip">
                        Suhu acuan <b>{refTemp.toFixed(0)} °C{isLiveTemp ? ' · live' : ''}</b>
                      </span>
                      <span
                        className={`level-tele-chip${
                          sampleFailInfo
                            ? sampleFailInfo.failRatePct >= 40
                              ? ' is-bad'
                              : sampleFailInfo.failRatePct >= 15
                                ? ' is-warn'
                                : ''
                            : ''
                        }`}
                      >
                        Sampel gagal{' '}
                        <b>
                          {sampleFailInfo
                            ? `${Math.round(sampleFailInfo.failRatePct)}% (${sampleFailInfo.rejected}/${sampleFailInfo.total})`
                            : '—'}
                        </b>
                      </span>
                      <span
                        className={`level-tele-chip${
                          !deviceOffline && reading?.rssi != null
                            ? reading.rssi <= -85
                              ? ' is-bad'
                              : reading.rssi <= -75
                                ? ' is-warn'
                                : ''
                            : ''
                        }`}
                      >
                        WiFi <b>{!deviceOffline && reading?.rssi != null ? `${Math.round(reading.rssi)} dBm` : '—'}</b>
                      </span>
                      <span className="level-tele-chip">
                        Rentang <b>{fmtCmId(water.fullCm)}–{fmtCmId(water.emptyCm)}</b>
                      </span>
                    </div>
                  </div>
                </>
              );
            })()}
          </div>

          <div className="card tank-card">
            {(() => {
              const pumpLow = reading?.relayLowPct ?? 20;
              const pumpHigh = reading?.relayHighPct ?? 90;
              const pumpConnected = !deviceOffline && reading?.relay1Mode != null;
              const pumpStateText = !pumpConnected
                ? 'Offline'
                : reading.relay1
                  ? `ON · ${reading.relay1Mode === 'auto' ? 'Auto' : 'Manual'}`
                  : `OFF · ${reading.relay1Mode === 'auto' ? 'Auto' : 'Manual'}`;
              const pumpStateClass = !pumpConnected
                ? 'is-offline'
                : reading.relay1
                  ? 'is-on'
                  : 'is-off';
              const tankModelLabel = activePreset?.model
                ? `${activePreset.model} · ${formatVolume(effectiveCapacity)}`
                : `Kustom · ${formatVolume(effectiveCapacity)}`;
              const gaugeLevel = water.filledPercent ?? water.lastWaterPercent ?? null;
              return (
                <>
                  <div className="tank-card-head">
                    <span className="eyebrow">Visual Tangki</span>
                    <span className="tank-model-badge">{tankModelLabel}</span>
                  </div>

                  <div className="tank-stage">
                    <TankGauge
                      levelPercent={gaugeLevel}
                      tone={displayStatus.tone}
                      lowPct={pumpLow}
                      highPct={pumpHigh}
                      measuredCm={targetInfo.measuredCm}
                      emptyCm={water.emptyCm}
                      stale={Boolean(reading?.stale)}
                    />
                  </div>

                  <div className="tank-specs-grid" aria-label="Ringkasan fisik dan pompa tangki">
                    <div className="tank-spec-tile">
                      <span className="tank-spec-label">Celah sensor</span>
                      <span className="tank-spec-value">
                        {targetInfo.measuredCm != null ? fmtCmId(targetInfo.measuredCm) : '—'}
                      </span>
                      <span className="tank-spec-sub">Penuh {fmtCmId(water.fullCm)}</span>
                    </div>

                    <div className="tank-spec-tile">
                      <span className="tank-spec-label">Tinggi air</span>
                      <span className="tank-spec-value">
                        {water.filledCm != null ? fmtCmId(water.filledCm) : '—'}
                      </span>
                      <span className="tank-spec-sub">Maks {fmtCmId(water.spanCm)}</span>
                    </div>

                    <div className="tank-spec-tile">
                      <span className="tank-spec-label">Kapasitas</span>
                      <span className="tank-spec-value">{formatVolume(effectiveCapacity)}</span>
                      <span className="tank-spec-sub">
                        {activeDiameterCm ? `Ø${Math.round(activeDiameterCm)} cm · ` : ''}
                        {water.capacitySource}
                      </span>
                    </div>

                    <div className="tank-spec-tile">
                      <span className="tank-spec-label">Pompa isi</span>
                      <span className={`tank-spec-value tank-pump-val ${pumpStateClass}`}>
                        {pumpStateText}
                      </span>
                      <span className="tank-spec-sub">
                        Auto ≤{Math.round(pumpLow)}% · ≥{Math.round(pumpHigh)}%
                      </span>
                    </div>
                  </div>
                </>
              );
            })()}
          </div>

          {(() => {
            const errProfile = computeSizeErrorProfile({
              emptyCm: water.emptyCm,
              fullCm: water.fullCm,
              capacityLiters: effectiveCapacity,
              diameterCm: activeDiameterCm,
              refTempC: effectiveRefTemp,
              liveTempC: reading?.tempC ?? null,
              spreadCm: !deviceOffline ? (reading?.spreadCm ?? null) : null,
              qualityScore: !deviceOffline ? (reading?.qualityScore ?? null) : null,
              failRatePct: !deviceOffline ? (sampleFailInfo?.failRatePct ?? null) : null,
              rssi: !deviceOffline ? (reading?.rssi ?? null) : null,
              presetLabel: activePreset?.label ?? null,
              presetModel: activePreset?.model ?? null,
            });
            const riskLabel =
              errProfile.risk === 'tinggi'
                ? 'Risiko Tinggi'
                : errProfile.risk === 'sedang'
                  ? 'Risiko Sedang'
                  : 'Risiko Rendah';
            const fmtPctErr = (v) => `±${v.toFixed(v < 1 ? 2 : 1).replace('.', ',')}%`;
            const fmtCmErr = (v) => `±${v.toFixed(v < 1 ? 2 : 1).replace('.', ',')} cm`;
            const coneText =
              errProfile.coneRatio != null && activeDiameterCm
                ? `Ø${Math.round(errProfile.coneCm)} / ${Math.round(activeDiameterCm)} cm`
                : `Ø${Math.round(errProfile.coneCm)} cm`;
            return (
              <div className={`card err-rate-card is-${errProfile.risk}`} aria-label="Estimasi error rate per ukuran wadah">
                <div className="err-rate-head">
                  <div className="err-rate-title-group">
                    <span className="eyebrow">Estimasi Error Rate · {errProfile.sizeLabel}</span>
                    <div className="err-rate-hero">
                      <span className={`err-rate-pct is-${errProfile.risk}`}>
                        {fmtPctErr(errProfile.totalErrPct)}
                      </span>
                      <span className="err-rate-eq">
                        {fmtCmErr(errProfile.totalErrCm)}
                        {effectiveCapacity > 0 ? ` · ±${formatVolume(errProfile.totalErrLiters)}` : ''}
                      </span>
                      <span className={`err-risk-badge is-${errProfile.risk}`}>{riskLabel}</span>
                    </div>
                  </div>

                  <div className="err-rate-breakdown" aria-label="Rincian sumber error">
                    <button
                      type="button"
                      className="err-mini-chip has-tip"
                      aria-label={`Sensor ${fmtPctErr(errProfile.sensorErrPct)}. Klik atau arahkan kursor untuk penjelasan.`}
                    >
                      <span>Sensor <b>{fmtPctErr(errProfile.sensorErrPct)}</b></span>
                      <span className="err-tip-icon" aria-hidden="true">?</span>
                      <span className="err-tip-popover" role="tooltip">
                        <b>Resolusi Sensor HC-SR04</b>
                        Ketelitian bawaan sensor (±0,3 cm) dibanding tinggi air aktif wadah ({Math.round(errProfile.spanCm)} cm). Makin dangkal wadah, persen error makin besar.
                      </span>
                    </button>

                    <button
                      type="button"
                      className="err-mini-chip has-tip"
                      aria-label={`Suhu ${fmtPctErr(errProfile.tempErrPct)}. Klik atau arahkan kursor untuk penjelasan.`}
                    >
                      <span>Suhu {errProfile.hasLiveTemp ? '(live)' : '(±5 °C)'} <b>{fmtPctErr(errProfile.tempErrPct)}</b></span>
                      <span className="err-tip-icon" aria-hidden="true">?</span>
                      <span className="err-tip-popover" role="tooltip">
                        <b>Drift Suhu Udara</b>
                        Kecepatan suara berubah ~0,17%/°C. {errProfile.hasLiveTemp
                          ? 'Sensor suhu aktif mengompensasi otomatis (sisa error ±0,5 °C).'
                          : 'Tanpa sensor suhu aktif, perubahan ±5 °C di ruang toren ikut menggeser hasil baca.'}
                      </span>
                    </button>

                    <button
                      type="button"
                      className="err-mini-chip has-tip is-align-end"
                      aria-label={`Kerucut ${coneText}. Klik atau arahkan kursor untuk penjelasan.`}
                    >
                      <span>Kerucut <b>{coneText}</b></span>
                      <span className="err-tip-icon" aria-hidden="true">?</span>
                      <span className="err-tip-popover" role="tooltip">
                        <b>Lebar Kerucut Pantulan (30°)</b>
                        Perkiraan lebar sorot ultrasonik di dasar wadah dibanding diameter tangki. Jika Ø kerucut lebih besar dari Ø tangki, sinyal berisiko memantul ke dinding samping.
                      </span>
                    </button>

                    {errProfile.liveSpreadCm > 0 && (
                      <button
                        type="button"
                        className="err-mini-chip has-tip is-warn is-align-end"
                        aria-label={`Riak ${fmtCmErr(errProfile.liveSpreadCm)}. Klik atau arahkan kursor untuk penjelasan.`}
                      >
                        <span>Riak <b>{fmtCmErr(errProfile.liveSpreadCm)}</b></span>
                        <span className="err-tip-icon" aria-hidden="true">?</span>
                        <span className="err-tip-popover" role="tooltip">
                          <b>Riak / Fluktuasi Langsung</b>
                          Selisih antar bacaan berurutan akibat gelombang, angin, atau cipratan air masuk di bawah sensor.
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="err-factors-grid">
                  {errProfile.factors.map((f) => (
                    <article key={f.id} className={`err-factor-item is-${f.severity}`}>
                      <div className="err-factor-head">
                        <span className={`err-factor-dot is-${f.severity}`} aria-hidden="true" />
                        <strong>{f.title}</strong>
                        <span className="err-factor-impact">{f.impact}</span>
                      </div>
                      <p className="err-factor-line">
                        <b>Penyebab:</b> {f.cause}
                      </p>
                      <p className="err-factor-line is-fix">
                        <b>Cara anulir:</b> {f.fix}
                      </p>
                    </article>
                  ))}
                </div>
              </div>
            );
          })()}
        </section>

        {/* 3D hanya di halaman khusus #/3d dan #/ultrasonic — tidak ada panel 3D di dashboard. */}

        <section id="kalibrasi" className="card grouped cal-card" aria-label="Pengaturan ukuran wadah">
          {(() => {
            const smallPresets = CONTAINER_PRESETS.filter((p) => p.liters <= 20);
            const homeTankPresets = CONTAINER_PRESETS.filter((p) => p.liters > 20 && p.liters <= 2250);
            const largeTankPresets = CONTAINER_PRESETS.filter((p) => p.liters > 2250);
            const hasLiveReading = targetInfo.measuredCm != null;
            const sensorBottomY = 24;
            const tankBottomY = 162;
            const fullRatio = water.emptyCm > 0 ? clamp(water.fullCm / water.emptyCm, 0.16, 0.44) : 0.2;
            const fullLineY = Math.round(sensorBottomY + fullRatio * (tankBottomY - sensorBottomY));
            const liveY =
              hasLiveReading && water.emptyCm > 0
                ? Math.round(sensorBottomY + clamp(targetInfo.measuredCm / water.emptyCm, 0, 1.04) * (tankBottomY - sensorBottomY))
                : null;
            const pumpLow = reading?.relayLowPct ?? 20;
            const pumpHigh = reading?.relayHighPct ?? 90;
            const pumpStatusLabel = reading
              ? `${reading.relay1 ? 'Menyala' : 'Mati'} · ${reading.relay1Mode === 'auto' ? 'Auto' : 'Manual'}`
              : 'Belum terhubung';

            const renderPresetBtn = (preset) => {
              const isSelected =
                Math.abs(water.emptyCm - preset.emptyCm) < 0.6 &&
                Math.abs(water.fullCm - preset.fullCm) < 0.6;
              const meta = preset.model
                ? `${preset.model}${preset.diameterCm && preset.heightCm ? ` · Ø${Math.round(preset.diameterCm)}×${Math.round(preset.heightCm)}` : ''}`
                : `${fmtCmId(preset.emptyCm - preset.fullCm)} air${preset.diameterCm ? ` · Ø${fmtCmId(preset.diameterCm)}` : ''}`;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={isSelected}
                  className={`cal-preset-tile${isSelected ? ' is-selected' : ''}`}
                  title={`${preset.model ? `${preset.model} · ` : ''}${preset.label} · ${preset.note}${preset.sourceUrl ? ` · ${preset.sourceLabel}` : ''}`}
                  onClick={() => applyPreset(preset)}
                >
                  <span className="cal-preset-label">{preset.label}</span>
                  <span className="cal-preset-meta">{meta}</span>
                </button>
              );
            };

            return (
              <>
                <div className="cal-head">
                  <div className="cal-head-copy">
                    <h2>Ukuran Wadah &amp; Kalibrasi</h2>
                    <p className="cal-hint">
                      Atur agar persen &amp; liter akurat. Pilih preset paling dekat, lalu sesuaikan manual bila perlu.
                    </p>
                  </div>
                  <span className={`cal-conn-badge${deviceOffline ? ' is-offline' : ' is-online'}`}>
                    <span className="cal-conn-dot" aria-hidden="true" />
                    {deviceOffline ? 'Offline · tidak bisa simpan ke alat' : 'Terhubung · tersimpan di ESP32'}
                  </span>
                </div>

                {/* Langkah 1: Preset */}
                <div className="cal-block">
                  <div className="cal-block-head">
                    <span className="cal-step-num" aria-hidden="true">1</span>
                    <div className="cal-block-title-wrap">
                      <h3>Pilih Ukuran Wadah (Preset Cepat)</h3>
                      <span className="cal-block-sub">
                        Sumber data toren:{' '}
                        <a href={TB_TANK_DATASHEET.url} target="_blank" rel="noreferrer">
                          Katalog Penguin TB Tank 2026 hlm. 12–13
                        </a>
                      </span>
                    </div>
                  </div>

                  <div className="cal-preset-groups" role="group" aria-label="Preset ukuran wadah dan toren">
                    <div className="cal-preset-group">
                      <span className="cal-group-label">Wadah uji</span>
                      <div className="preset-row">{smallPresets.map(renderPresetBtn)}</div>
                    </div>
                    <div className="cal-preset-group">
                      <span className="cal-group-label">Toren rumah</span>
                      <div className="preset-row">{homeTankPresets.map(renderPresetBtn)}</div>
                    </div>
                    <div className="cal-preset-group">
                      <span className="cal-group-label">Toren besar</span>
                      <div className="preset-row">{largeTankPresets.map(renderPresetBtn)}</div>
                    </div>
                  </div>

                  <p className={`cal-preset-note${activePreset ? ' is-matched' : ''}`}>
                    {activePreset ? (
                      <>
                        <b>Aktif: {activePreset.model ? `${activePreset.model} · ${activePreset.label}` : activePreset.label}</b>
                        {' — '}
                        {activePreset.note}
                        {activePreset.sourceUrl && (
                          <>
                            {' · '}
                            <a href={activePreset.sourceUrl} target="_blank" rel="noreferrer">
                              {activePreset.sourceLabel}
                            </a>
                          </>
                        )}
                      </>
                    ) : (
                      <>
                        <b>Ukuran aktif (kustom):</b> Kosong <b>{fmtCmId(water.emptyCm)}</b> · Penuh <b>{fmtCmId(water.fullCm)}</b> · Tinggi air <b>{fmtCmId(water.spanCm)}</b>. Klik salah satu preset di atas atau ubah di langkah 2.
                      </>
                    )}
                  </p>
                </div>

                {/* Langkah 2: Diagram + Input Manual berdampingan */}
                <div className="cal-body-grid">
                  <div className="cal-diagram-panel">
                    <div className="cal-panel-label">Ilustrasi Jarak Sensor</div>
                    <svg
                      className="cal-diagram"
                      viewBox="0 0 264 184"
                      role="img"
                      aria-label={`Diagram wadah: celah penuh ${water.fullCm} cm, tinggi air 100% ${water.spanCm.toFixed(1)} cm, jarak kosong sensor ke dasar ${water.emptyCm} cm, terbaca sekarang ${hasLiveReading ? `${targetInfo.measuredCm.toFixed(1)} cm` : 'belum ada'}`}
                    >
                      {/* Sensor di atas */}
                      <rect x="96" y="4" width="60" height="16" rx="5" className="cd-sensor" />
                      <circle cx="111" cy="12" r="2.6" className="cd-sensor-hole" />
                      <circle cx="141" cy="12" r="2.6" className="cd-sensor-hole" />
                      <text x="126" y="34" textAnchor="middle" className="cd-tag-muted">Sensor (0 cm)</text>

                      {/* Dinding & air */}
                      <rect x="70" y="38" width="112" height="128" rx="12" className="cd-tank" />
                      <rect
                        x="74"
                        y={fullLineY}
                        width="104"
                        height={Math.max(12, tankBottomY - fullLineY)}
                        rx="8"
                        className="cd-water"
                      />
                      <line x1="70" y1={fullLineY} x2="182" y2={fullLineY} className="cd-full-line" />

                      {/* Celah penuh (kiri, oranye) */}
                      <line x1="58" y1={sensorBottomY} x2="58" y2={fullLineY} className="cd-dim-full" />
                      <line x1="53" y1={sensorBottomY} x2="63" y2={sensorBottomY} className="cd-dim-full" />
                      <line x1="53" y1={fullLineY} x2="63" y2={fullLineY} className="cd-dim-full" />
                      <text x="48" y={Math.round((sensorBottomY + fullLineY) / 2) - 2} textAnchor="end" className="cd-tag cd-tag-full">Penuh</text>
                      <text x="48" y={Math.round((sensorBottomY + fullLineY) / 2) + 9} textAnchor="end" className="cd-val cd-tag-full">{fmtCmId(water.fullCm)}</text>

                      {/* Tinggi air 100% (tengah, biru) */}
                      <text x="126" y={Math.round((fullLineY + tankBottomY) / 2) - 3} textAnchor="middle" className="cd-tag cd-tag-water">Tinggi air 100%</text>
                      <text x="126" y={Math.round((fullLineY + tankBottomY) / 2) + 10} textAnchor="middle" className="cd-val cd-tag-water">{fmtCmId(water.spanCm)}</text>

                      {/* Jarak kosong total (kanan, abu-abu) */}
                      <line x1="194" y1={sensorBottomY} x2="194" y2={tankBottomY} className="cd-dim-empty" />
                      <line x1="189" y1={sensorBottomY} x2="199" y2={sensorBottomY} className="cd-dim-empty" />
                      <line x1="189" y1={tankBottomY} x2="199" y2={tankBottomY} className="cd-dim-empty" />
                      <text x="204" y={Math.round((sensorBottomY + tankBottomY) / 2) - 2} textAnchor="start" className="cd-tag cd-tag-empty">Kosong</text>
                      <text x="204" y={Math.round((sensorBottomY + tankBottomY) / 2) + 9} textAnchor="start" className="cd-val cd-tag-empty">{fmtCmId(water.emptyCm)}</text>

                      {/* Dasar wadah */}
                      <text x="126" y="179" textAnchor="middle" className="cd-tag-muted">Dasar wadah (0%)</text>

                      {/* Marker bacaan sensor live */}
                      {liveY != null && (
                        <g className="cd-live-marker">
                          <line x1="70" y1={liveY} x2="182" y2={liveY} className="cd-live-line" />
                          <circle cx="70" cy={liveY} r="3.5" className="cd-live-dot" />
                          <circle cx="182" cy={liveY} r="3.5" className="cd-live-dot" />
                        </g>
                      )}
                    </svg>

                    <div className="cal-legend">
                      <div className="cal-legend-item">
                        <span className="cal-swatch gap" aria-hidden="true" />
                        <span>Celah penuh</span>
                        <b>{fmtCmId(water.fullCm)}</b>
                      </div>
                      <div className="cal-legend-item">
                        <span className="cal-swatch water" aria-hidden="true" />
                        <span>Tinggi air</span>
                        <b>{fmtCmId(water.spanCm)}</b>
                      </div>
                      <div className="cal-legend-item">
                        <span className="cal-swatch empty" aria-hidden="true" />
                        <span>Jarak kosong</span>
                        <b>{fmtCmId(water.emptyCm)}</b>
                      </div>
                      <div className="cal-legend-item cal-legend-live">
                        <span className="cal-swatch live" aria-hidden="true" />
                        <span>Terbaca live</span>
                        <b>{fmtCmId(targetInfo.measuredCm)}</b>
                        <span className="cal-legend-sub">{targetInfo.title}</span>
                      </div>
                    </div>
                  </div>

                  <div className="cal-steps-panel">
                    <div className="cal-block-head">
                      <span className="cal-step-num" aria-hidden="true">2</span>
                      <div className="cal-block-title-wrap">
                        <h3>Sesuaikan Manual (Opsional)</h3>
                        <span className="cal-block-sub">
                          Ukur dengan meteran lalu tekan <b>Set</b>, atau tekan <b>Ukur</b> untuk memakai bacaan sensor saat ini.
                        </span>
                      </div>
                    </div>

                    <div className="cal-field-list">
                      <div className="cal-row">
                        <div className="cal-row-info">
                          <span className="row-label">Jarak penuh (100%)</span>
                          <span className="row-label-sub">Celah aman dari sensor ke air penuh (2–395 cm)</span>
                        </div>
                        <span className="cal-controls">
                          <button
                            type="button"
                            className="pill-btn small"
                            disabled={!hasLiveReading}
                            title={
                              hasLiveReading
                                ? 'Simpan jarak sensor yang sedang terbaca sebagai titik penuh'
                                : 'Perlu bacaan sensor aktif via USB atau MQTT'
                            }
                            onClick={() => deviceCommand('Tangkap celah aman penuh', 'cal full')}
                          >
                            Ukur
                          </button>
                          <span className="cal-field">
                            <input
                              type="number"
                              min="2"
                              max="395"
                              step="0.1"
                              value={fullCmDraft}
                              onChange={(e) => setFullCmDraft(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              placeholder="cm"
                              aria-label="Jarak sensor ke garis penuh dalam sentimeter"
                            />
                            <span className="cal-unit">cm</span>
                          </span>
                          <button type="button" className="pill-btn small cal-set-btn" onClick={() => sendCalNumeric('full')}>
                            Set
                          </button>
                        </span>
                      </div>

                      <div className="cal-row">
                        <div className="cal-row-info">
                          <span className="row-label">Jarak kosong</span>
                          <span className="row-label-sub">Dari sensor ke dasar wadah (4,5–400 cm)</span>
                        </div>
                        <span className="cal-controls">
                          <button
                            type="button"
                            className="pill-btn small"
                            disabled={!hasLiveReading}
                            title={
                              hasLiveReading
                                ? 'Simpan jarak sensor yang sedang terbaca sebagai titik kosong'
                                : 'Perlu bacaan sensor aktif via USB atau MQTT'
                            }
                            onClick={() => deviceCommand('Tangkap jarak dasar kosong', 'cal empty')}
                          >
                            Ukur
                          </button>
                          <span className="cal-field">
                            <input
                              type="number"
                              min="4.5"
                              max="400"
                              step="0.1"
                              value={emptyCmDraft}
                              onChange={(e) => setEmptyCmDraft(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              placeholder="cm"
                              aria-label="Jarak sensor ke dasar saat kosong dalam sentimeter"
                            />
                            <span className="cal-unit">cm</span>
                          </span>
                          <button type="button" className="pill-btn small cal-set-btn" onClick={() => sendCalNumeric('empty')}>
                            Set
                          </button>
                        </span>
                      </div>

                      <div className="cal-row">
                        <div className="cal-row-info">
                          <span className="row-label">
                            Kapasitas wadah
                            <span className="cal-source-tag">
                              {water.capacitySource && water.capacitySource !== 'otomatis'
                                ? water.capacitySource
                                : 'otomatis'}
                            </span>
                          </span>
                          <span className="row-label-sub">
                            Kosongkan untuk estimasi otomatis dari tinggi &amp; diameter.
                          </span>
                        </div>
                        <span className="cal-controls">
                          <span className="cal-field">
                            <input
                              id="cap-input"
                              type="number"
                              min="0.1"
                              step="any"
                              value={capDraft}
                              onChange={(e) => setCapDraft(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitCapacity(capDraft);
                              }}
                              placeholder="otomatis"
                              aria-label="Kapasitas wadah dalam liter"
                            />
                            <span className="cal-unit">L</span>
                          </span>
                          <button type="button" className="pill-btn small cal-set-btn" onClick={() => commitCapacity(capDraft)}>
                            Set
                          </button>
                        </span>
                      </div>

                      <div className="cal-row">
                        <div className="cal-row-info">
                          <span className="row-label">
                            Diameter tangki
                            <span className="cal-source-tag">{diameterSourceLabel}</span>
                          </span>
                          <span className="row-label-sub">
                            Dipakai untuk rasio kerucut ultrasonik. Kosongkan untuk mengikuti preset.
                          </span>
                        </div>
                        <span className="cal-controls">
                          <span className="cal-field">
                            <input
                              id="diameter-input"
                              type="number"
                              min="4"
                              max="400"
                              step="any"
                              value={diameterDraft}
                              onChange={(e) => setDiameterDraft(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitDiameter(diameterDraft);
                              }}
                              placeholder={activeDiameterCm ? String(Math.round(activeDiameterCm * 10) / 10) : 'otomatis'}
                              aria-label="Diameter tangki dalam sentimeter"
                            />
                            <span className="cal-unit">cm</span>
                          </span>
                          <button type="button" className="pill-btn small cal-set-btn" onClick={() => commitDiameter(diameterDraft)}>
                            Set
                          </button>
                        </span>
                      </div>

                      <div className="cal-row">
                        <div className="cal-row-info">
                          <span className="row-label">
                            Suhu udara acuan
                            <span className="cal-source-tag">
                              {reading?.tempC != null ? 'live sensor' : 'manual'}
                            </span>
                          </span>
                          <span className="row-label-sub">
                            Dipakai untuk koreksi kecepatan suara saat sensor suhu belum terpasang.
                          </span>
                        </div>
                        <span className="cal-controls">
                          <span className="cal-field">
                            <input
                              id="reftemp-input"
                              type="number"
                              min="0"
                              max="60"
                              step="0.5"
                              value={refTempDraft}
                              onChange={(e) => setRefTempDraft(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRefTemp(refTempDraft);
                              }}
                              placeholder="28"
                              aria-label="Suhu udara acuan dalam derajat Celsius"
                            />
                            <span className="cal-unit">°C</span>
                          </span>
                          <button type="button" className="pill-btn small cal-set-btn" onClick={() => commitRefTemp(refTempDraft)}>
                            Set
                          </button>
                        </span>
                      </div>
                    </div>

                    {!hasLiveReading && (
                      <p className="cal-inline-note">
                        Tombol <b>Ukur</b> aktif otomatis saat sensor terhubung lewat USB atau MQTT. Kapasitas tetap bisa disimpan lokal di browser.
                      </p>
                    )}
                  </div>
                </div>

                {/* Langkah 3: Kontrol Pompa terpisah agar tidak tercampur dengan ukuran wadah */}
                <div className="cal-block cal-pump-block">
                  <div className="cal-pump-row">
                    <div className="cal-pump-info">
                      <span className="cal-step-num" aria-hidden="true">3</span>
                      <div className="cal-block-title-wrap">
                        <div className="cal-pump-title-line">
                          <h3>Pompa Isi</h3>
                          <span className="cal-hw-tag">Relay 1 · GPIO26</span>
                          <span className={`relay-state${reading?.relay1 ? ' is-on' : ''}`}>
                            <span className="relay-dot" aria-hidden="true" />
                            {pumpStatusLabel}
                          </span>
                        </div>
                        <span className="cal-block-sub">
                          Mode <b>Auto</b> menyalakan pompa saat air ≤ <b>{pumpLow}%</b> dan mematikan saat ≥ <b>{pumpHigh}%</b>.
                        </span>
                      </div>
                    </div>

                    <div className="relay-actions" role="group" aria-label="Mode pompa isi">
                      <button
                        type="button"
                        className={`pill-btn small${reading?.relay1Mode === 'auto' ? ' is-active' : ''}`}
                        onClick={() => deviceCommand('Relay 1 AUTO', 'relay1 auto')}
                      >
                        Auto
                      </button>
                      <button
                        type="button"
                        className={`pill-btn small${reading != null && reading.relay1Mode !== 'auto' && reading.relay1 === true ? ' is-active' : ''}`}
                        onClick={() => deviceCommand('Relay 1 ON', 'relay1 on')}
                      >
                        ON
                      </button>
                      <button
                        type="button"
                        className={`pill-btn small${reading != null && reading.relay1Mode !== 'auto' && reading.relay1 !== true ? ' is-active' : ''}`}
                        onClick={() => deviceCommand('Relay 1 OFF', 'relay1 off')}
                      >
                        OFF
                      </button>
                    </div>
                  </div>

                  {(() => {
                    const loParsed = parseFloat(relayLowDraft);
                    const hiParsed = parseFloat(relayHighDraft);
                    const thresholdValid =
                      Number.isFinite(loParsed) &&
                      Number.isFinite(hiParsed) &&
                      loParsed >= 0 &&
                      hiParsed <= 100 &&
                      hiParsed - loParsed >= 5;
                    const barLo = Number.isFinite(loParsed) ? clamp(loParsed, 0, 100) : pumpLow;
                    const barHi = Number.isFinite(hiParsed) ? clamp(hiParsed, 0, 100) : pumpHigh;
                    const pumpPresets = [
                      [15, 85],
                      [20, 90],
                      [30, 95],
                      [40, 80],
                    ];
                    return (
                      <div className="cal-pump-thresholds">
                        <div className="cal-pump-thresh-top">
                          <span className="cal-pump-thresh-title">Atur batas mode Auto (%)</span>
                          <div className="cal-pump-presets" role="group" aria-label="Preset ambang pompa otomatis">
                            {pumpPresets.map(([pLo, pHi]) => {
                              const active =
                                Math.round(loParsed) === pLo && Math.round(hiParsed) === pHi;
                              return (
                                <button
                                  key={`${pLo}-${pHi}`}
                                  type="button"
                                  className={`cal-pump-chip${active ? ' is-active' : ''}`}
                                  onClick={() => {
                                    setRelayLowDraft(String(pLo));
                                    setRelayHighDraft(String(pHi));
                                  }}
                                >
                                  {pLo}%–{pHi}%
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div
                          className="cal-thresh-bar"
                          aria-hidden="true"
                        >
                          <div className="cal-thresh-seg is-fill" style={{ width: `${Math.min(barLo, barHi)}%` }} />
                          <div
                            className="cal-thresh-seg is-hold"
                            style={{
                              left: `${Math.min(barLo, barHi)}%`,
                              width: `${Math.max(0, barHi - barLo)}%`,
                            }}
                          />
                          <div
                            className="cal-thresh-seg is-stop"
                            style={{
                              left: `${Math.max(barLo, barHi)}%`,
                              width: `${Math.max(0, 100 - Math.max(barLo, barHi))}%`,
                            }}
                          />
                        </div>

                        <div className="cal-pump-thresh-controls">
                          <label className="cal-thresh-field">
                            <span className="cal-thresh-label">
                              <span className="cal-thresh-dot is-fill" aria-hidden="true" />
                              Nyala saat ≤
                            </span>
                            <span className="cal-field">
                              <input
                                type="number"
                                min="0"
                                max="95"
                                step="1"
                                value={relayLowDraft}
                                onChange={(e) => setRelayLowDraft(e.target.value)}
                                onFocus={(e) => e.target.select()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') sendRelayThresholds();
                                }}
                                aria-label="Batas bawah pompa menyala otomatis dalam persen"
                              />
                              <span className="cal-unit">%</span>
                            </span>
                          </label>

                          <label className="cal-thresh-field">
                            <span className="cal-thresh-label">
                              <span className="cal-thresh-dot is-stop" aria-hidden="true" />
                              Mati saat ≥
                            </span>
                            <span className="cal-field">
                              <input
                                type="number"
                                min="5"
                                max="100"
                                step="1"
                                value={relayHighDraft}
                                onChange={(e) => setRelayHighDraft(e.target.value)}
                                onFocus={(e) => e.target.select()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') sendRelayThresholds();
                                }}
                                aria-label="Batas atas pompa mati otomatis dalam persen"
                              />
                              <span className="cal-unit">%</span>
                            </span>
                          </label>

                          <button
                            type="button"
                            className="pill-btn small cal-set-btn"
                            onClick={sendRelayThresholds}
                          >
                            Set
                          </button>
                        </div>

                        <p className={`cal-pump-thresh-note${thresholdValid ? '' : ' is-error'}`}>
                          {thresholdValid
                            ? `Aktif di alat: ≤ ${pumpLow}% nyala / ≥ ${pumpHigh}% mati. Klik Set untuk menyimpan ambang ${Math.round(loParsed)}%–${Math.round(hiParsed)}% ke ESP32.`
                            : 'Batas nyala harus 0–95%, batas mati 5–100%, dengan selisih minimal 5%.'}
                        </p>
                      </div>
                    );
                  })()}
                </div>

                {/* Ringkasan & Reset */}
                <div className="cal-row cal-row-foot">
                  <div className="cal-foot-summary">
                    <span>Terisi <b>{water.filledLiters != null ? formatVolume(water.filledLiters) : '—'}</b></span>
                    <span className="cal-foot-sep" aria-hidden="true">·</span>
                    <span>Sisa ruang <b>{water.unfilledLiters != null ? formatVolume(water.unfilledLiters) : '—'}</b></span>
                  </div>
                  <span className="cal-foot-actions">
                    <button
                      type="button"
                      className="pill-btn small"
                      title="Hapus hitungan sesi pengisian aktif di ESP32"
                      onClick={() => deviceCommand('Reset sesi pengisian', 'session reset')}
                    >
                      Reset sesi
                    </button>
                    <button
                      type="button"
                      className="pill-btn small"
                      title="Kembalikan jarak kosong, penuh, dan kapasitas ke nilai bawaan"
                      onClick={() => {
                        setLocalCapacity(0);
                        lsSet('toren-capacity', '0');
                        setEmptyCmDraft(draftCmText(water.emptyCm));
                        setFullCmDraft(draftCmText(water.fullCm));
                        setCapDraft(draftLitersText(effectiveCapacity));
                        deviceCommand('Reset ke default toren', 'cal reset');
                      }}
                    >
                      Reset default
                    </button>
                  </span>
                </div>
              </>
            );
          })()}
        </section>

        <section id="riwayat" className="card chart-card" aria-label="Riwayat level">
          <div className="card-header">
            <div>
              <h2>Riwayat Level</h2>
              <div className="secondary-text chart-stats-inline">
                {chartStats
                  ? `Min ${chartStats.min.toFixed(1)}% · Maks ${chartStats.max.toFixed(1)}% · Rata-rata ${chartStats.avg.toFixed(1)}%`
                  : 'Belum ada data pada rentang ini'}
              </div>
            </div>
            <div className="header-actions">
              <div className="segmented" role="tablist" aria-label="Rentang waktu">
                {[
                  ['live', 'Live'],
                  ['10m', '10 mnt'],
                  ['1h', '1 jam'],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={range === key}
                    className={range === key ? 'selected' : ''}
                    onClick={() => setRange(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button type="button" className="pill-btn small" onClick={exportCsv} disabled={!visibleHistory.length}>
                {Icons.download} CSV
              </button>
            </div>
          </div>
          <HistoryChart points={visibleHistory} />
        </section>

        <section id="logserial" className="card log-card events-card" aria-label="50 event terakhir">
          <div className="events-head">
            <h2>Event Terakhir</h2>
            <a className="pill-btn small" href="#/log">Buka Log Serial</a>
          </div>
          <div className="events-list">
            {logs.length === 0 ? (
              <div className="log-empty">
                Belum ada event. {usbConnected || connection === 'connected' ? 'Menunggu log dari device…' : 'Tidak terhubung ke USB/MQTT.'}
              </div>
            ) : (
              logs.slice(-50).map((entry, i) => (
                <div className="evt-row" key={`${entry.receivedAt.getTime()}-${i}`}>
                  <span className="evt-time">{entry.receivedAt.toLocaleTimeString('id-ID')}</span>
                  <span className={`log-level level-${entry.level.toLowerCase()}`}>{entry.level}</span>
                  <span className="log-tag">{entry.tag}</span>
                  <span className="evt-msg">{entry.message}</span>
                </div>
              ))
            )}
          </div>
          <p className="secondary-text log-note">
            50 event terakhir · log lengkap (filter/cari/unduh) di <a href="#/log">halaman Log Serial</a>
          </p>
        </section>

        <section className="card grouped stats-section" aria-label="Detail pengukuran">
          <div className="group-row">
            <span className="row-icon blue">{Icons.ruler}</span>
            <span className="row-label">Jarak ultrasonik (nyata)</span>
            <span className="row-value">
              {targetInfo.measuredCm != null
                ? `${targetInfo.measuredCm.toFixed(1)} cm · ${targetInfo.title}`
                : targetInfo.kind === 'langit'
                  ? '> 400 cm · Langit / terbuka'
                  : '—'}
            </span>
          </div>
          <div className="group-row">
            <span className="row-icon teal">{Icons.waves}</span>
            <span className="row-label">Tinggi air / Sisa ruang</span>
            <span className="row-value">
              {water.filledCm != null && water.unfilledCm != null
                ? `${water.filledCm.toFixed(1)} cm isi · ${water.unfilledCm.toFixed(1)} cm kosong`
                : '—'}
            </span>
          </div>
          <div className="group-row">
            <span className="row-icon purple">{Icons.droplet}</span>
            <span className="row-label">Kapasitas total ({water.capacitySource})</span>
            <button
              type="button"
              className="row-value cap-edit-btn"
              title="Klik untuk memilih ukuran wadah/toren atau mengubah kapasitas"
              aria-label="Ubah kapasitas toren"
              onClick={openCapacityEditor}
            >
              {effectiveCapacity > 0 ? formatVolume(effectiveCapacity) : '— L'}
              <span className="cap-edit-icon" aria-hidden="true">{Icons.edit}</span>
            </button>
          </div>
          <div className="group-row">
            <span className="row-icon green">{Icons.chart}</span>
            <span className="row-label">Ringkasan hari ini</span>
            <span className="row-value">
              {reading?.todayFilledLiter != null || reading?.todayUsedLiter != null
                ? `+${formatVolume(reading?.todayFilledLiter ?? 0)} diisi · -${formatVolume(reading?.todayUsedLiter ?? 0)} dipakai`
                : '—'}
            </span>
          </div>
          <div className="group-row last">
            <span className="row-icon orange">{Icons.clock}</span>
            <span className="row-label">Uptime alat</span>
            <span className="row-value">{formatUptime(reading?.uptimeMs)}</span>
          </div>
        </section>

        <section id="perangkat" className="card grouped" aria-label="Perangkat">
          <div className="group-row">
            <span className="row-icon gray">{Icons.cpu}</span>
            <span className="row-label">Perangkat</span>
            <span className="row-value">{reading?.device ?? '—'}</span>
          </div>
          <div className="group-row">
            <span className="row-icon purple">{Icons.gauge}</span>
            <span className="row-label">Kualitas</span>
            <span className="row-value">
              {reading?.quality
                ? `${reading.quality}${reading.qualityScore != null ? ` (${reading.qualityScore})` : ''}`
                : '—'}
            </span>
          </div>
          <div className="group-row">
            <span className="row-icon orange">{Icons.terminal}</span>
            <span className="row-label">Listrik</span>
            <span className="row-value">{electricText}</span>
          </div>
          <div className="group-row">
            <span className="row-icon blue">{Icons.clock}</span>
            <span className="row-label">Boot</span>
            <span
              className="row-value"
              title={
                reading
                  ? `fw ${reading.firmwareVersion ?? '-'} · reset ${reading.resetReason ?? '-'} · brownout ${reading.brownoutCount ?? 0} · WDT ${reading.wdtCount ?? 0} · panic ${reading.panicCount ?? 0}`
                  : undefined
              }
            >
              {bootText}
            </span>
          </div>
          <div className="group-row">
            <span className="row-icon blue">{Icons.wifi}</span>
            <span className="row-label">Sinyal WiFi</span>
            <span
              className={`row-value${
                !deviceOffline && reading?.rssi != null
                  ? reading.rssi <= -85
                    ? ' is-bad'
                    : reading.rssi <= -75
                      ? ' is-warn'
                      : ' is-good'
                  : ''
              }`}
            >
              {!deviceOffline && reading?.rssi != null
                ? `${Math.round(reading.rssi)} dBm (${
                    reading.rssi > -67
                      ? 'kuat'
                      : reading.rssi > -75
                        ? 'cukup'
                        : reading.rssi > -85
                          ? 'lemah'
                          : 'sangat lemah'
                  })`
                : '—'}
            </span>
          </div>
          <div className="group-row">
            <span className="row-icon orange">{Icons.waves}</span>
            <span className="row-label">Sampel gagal</span>
            <span
              className={`row-value${
                sampleFailInfo
                  ? sampleFailInfo.failRatePct >= 40
                    ? ' is-bad'
                    : sampleFailInfo.failRatePct >= 15
                      ? ' is-warn'
                      : ' is-good'
                  : ''
              }`}
            >
              {sampleFailInfo
                ? `${Math.round(sampleFailInfo.failRatePct)}% (${sampleFailInfo.rejected}/${sampleFailInfo.total} ditolak)`
                : '—'}
            </span>
          </div>
          <div className="group-row last">
            <span className="row-icon green">{Icons.ruler}</span>
            <span className="row-label">Kalibrasi</span>
            <span className="row-value">
              {reading?.sensorEmptyCm != null
                ? `${reading.sensorEmptyCm}/${reading.sensorFullCm} cm`
                : '—'}
            </span>
          </div>
        </section>

        {otaOpen && (
          <div className="sheet-backdrop" onClick={() => setOtaOpen(false)}>
            <div
              className="sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Update firmware OTA"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sheet-icon">{Icons.update}</div>
              <h2>Update Firmware (OTA)</h2>
              <p className="sheet-text">
                Perangkat <b>{reading?.device ?? '—'}</b> berjalan di versi{' '}
                <b>{reading?.firmwareVersion ?? '—'}</b>
                {latestRelease ? (
                  <>
                    {' '}· rilis terbaru di GitHub: <b>{latestRelease}</b>
                  </>
                ) : GITHUB_OWNER && GITHUB_REPO ? (
                  <> · memeriksa rilis terbaru…</>
                ) : (
                  <> · repo GitHub belum diatur di dashboard</>
                )}
                . Masukkan kata sandi admin untuk memicu pemeriksaan & update dari GitHub Releases.
              </p>
              <form onSubmit={submitOta}>
                <input
                  type="password"
                  value={otaPassword}
                  onChange={(e) => {
                    setOtaPassword(e.target.value);
                    setOtaError('');
                  }}
                  placeholder="Kata sandi admin"
                  aria-label="Kata sandi admin OTA"
                  autoFocus
                  autoComplete="off"
                />
                {otaError && <div className="sheet-error">{otaError}</div>}
                <div className="sheet-actions">
                  <button type="button" className="pill-btn" onClick={() => setOtaOpen(false)}>
                    Batal
                  </button>
                  <button type="submit" className="pill-btn sheet-primary">
                    Periksa &amp; Update
                  </button>
                </div>
              </form>
              <p className="sheet-note">
                Password hanya gerbang UI di browser ini. Proteksi sebenarnya ada di kredensial broker MQTT dan
                repo GitHub.
              </p>
            </div>
          </div>
        )}

        {otaProgressOpen && (
          <div className="sheet-backdrop" onClick={() => setOtaProgressOpen(false)}>
            <div
              className="sheet ota-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Progres update OTA"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sheet-icon">{Icons.update}</div>
              <h2>Progres Update OTA</h2>

              <div className={`ota-status-banner tone-${otaStatus}`}>
                <span className="ota-status-dot" aria-hidden="true" />
                {otaStatus === 'berhasil'
                  ? 'Berhasil — perangkat restart ke firmware baru'
                  : otaStatus === 'gagal'
                    ? 'Gagal memperbarui firmware'
                    : otaStatus === 'timeout'
                      ? 'Tidak ada respons dari perangkat'
                      : 'Update sedang berjalan…'}
              </div>

              <div className="ota-progress-track" role="progressbar" aria-valuenow={otaPercent} aria-valuemin="0" aria-valuemax="100">
                <div
                  className={`ota-progress-bar tone-${otaStatus}`}
                  style={{ width: `${otaPercent}%` }}
                />
              </div>
              <div className="ota-progress-meta">
                <span>{otaPercent}%</span>
                <span>
                  {otaSteps.find((s) => !s.done)?.label ?? 'Selesai'}
                </span>
              </div>

              <ol className="ota-steps">
                {otaSteps.map((step, i) => {
                  const done = step.done;
                  const active = !done && otaSteps.findIndex((s) => !s.done) === i && otaStatus === 'berlangsung';
                  return (
                    <li key={step.label} className={done ? 'done' : active ? 'active' : ''}>
                      <span className="ota-step-mark">{done ? '✓' : i + 1}</span>
                      {step.label}
                    </li>
                  );
                })}
              </ol>

              {otaChartPoints.length >= 2 && (
                <svg className="ota-chart" viewBox="0 0 320 90" role="img" aria-label="Grafik progres unduhan OTA">
                  <line x1="8" y1="78" x2="312" y2="78" className="ota-chart-axis" />
                  <line x1="8" y1="10" x2="312" y2="10" className="ota-chart-axis" />
                  <polyline
                    points={(() => {
                      const minT = otaChartPoints[0].t;
                      const maxT = Math.max(clockNow.getTime(), otaChartPoints[otaChartPoints.length - 1].t, minT + 1000);
                      return otaChartPoints
                        .map((p) => `${(8 + ((p.t - minT) / (maxT - minT)) * 304).toFixed(1)},${(78 - p.pct * 0.68).toFixed(1)}`)
                        .join(' ');
                    })()}
                    className="ota-chart-line"
                  />
                  <text x="10" y="88" className="ota-chart-text">waktu</text>
                  <text x="310" y="12" textAnchor="end" className="ota-chart-text">progres</text>
                </svg>
              )}

              <div className={`ota-cause tone-${otaStatus}`}>
                <b>{otaStatus === 'berhasil' ? 'Keterangan:' : otaStatus === 'berlangsung' ? 'Status:' : 'Penyebab:'}</b>{' '}
                {otaCause}
              </div>

              <div className="ota-logs" aria-live="polite">
                {otaLogs.length === 0 ? (
                  <div className="ota-logs-empty">Menunggu log OTA dari perangkat…</div>
                ) : (
                  otaLogs.slice(-8).map((l, i) => (
                    <div className="log-row" key={`${l.receivedAt.getTime()}-${i}`}>
                      <span className="log-time">{l.receivedAt.toLocaleTimeString('id-ID')}</span>
                      <span className={`log-level level-${l.level.toLowerCase()}`}>{l.level}</span>
                      <span className="log-tag">{l.tag}</span>
                      <span className="log-msg">{l.message}</span>
                    </div>
                  ))
                )}
              </div>

              <div className="sheet-actions">
                <button type="button" className="pill-btn sheet-primary" onClick={() => setOtaProgressOpen(false)}>
                  {otaStatus === 'berlangsung' ? 'Tutup (tetap berjalan)' : 'Tutup'}
                </button>
              </div>
            </div>
          </div>
        )}

        {popup && (
          <div className="sheet-backdrop" onClick={() => setPopup(null)}>
            <div
              className="sheet popup-sheet"
              role="alertdialog"
              aria-modal="true"
              aria-label={popup.title}
              onClick={(e) => e.stopPropagation()}
            >
              <div className={`sheet-icon popup-icon tone-${popup.tone}`}>{popup.tone === 'warn' ? '!' : 'i'}</div>
              <h2>{popup.title}</h2>
              <p className="sheet-text">{popup.message}</p>
              <div className="sheet-actions popup-actions">
                <button type="button" className="pill-btn sheet-primary" onClick={() => setPopup(null)} autoFocus>
                  OK
                </button>
              </div>
            </div>
          </div>
        )}

        <p className="footer-note">ESP32 + HC-SR04 · MQTT/EMQX Cloud · Monitoring saja (auto pompa menyusul)</p>
      </main>
      )}
    </div>
  );
}
