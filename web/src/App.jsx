import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import mqtt from 'mqtt';
import { useHashView } from './hooks/useHashView.js';
import { VIEW_DASHBOARD, VIEW_TANK3D, VIEW_ULTRASONIC, isPageView } from './lib/viewRouter.js';
import NoWebGLCard from './components/NoWebGLCard.jsx';

// Dev (Vite dev server / localhost): data REAL bila VITE_MQTT_WS_URL diisi
// (.env.local) + log/perintah USB lewat bridge lokal; simulasi hanya bila kosong.
// Prod (GitHub Pages / APK): MQTT dari GitHub vars, tanpa bridge USB.
const IS_DEV_SERVER = import.meta.env.DEV;
const APP_ENV_LABEL = import.meta.env.MODE === 'production' ? 'PROD' : 'DEV';
const MQTT_WS_URL = (import.meta.env.VITE_MQTT_WS_URL || '').trim();
const USB_BRIDGE_URL = 'ws://127.0.0.1:8787';
const MQTT_TOPIC = import.meta.env.VITE_MQTT_TOPIC || 'toren/level';
const MQTT_USERNAME = import.meta.env.VITE_MQTT_USERNAME || '';
const MQTT_PASSWORD = import.meta.env.VITE_MQTT_PASSWORD || '';
// Firmware publishes leveled serial logs to "<prefix>/log" (e.g. toren/level -> toren/log).
const MQTT_LOG_TOPIC = (() => {
  const parts = MQTT_TOPIC.split('/');
  parts[parts.length - 1] = 'log';
  return parts.join('/');
})();
const deriveTopic = (leaf) => {
  const parts = MQTT_TOPIC.split('/');
  parts[parts.length - 1] = leaf;
  return parts.join('/');
};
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

// Mirrors the calibration defaults in src/main.cpp (used only in simulation mode).
const SIM_EMPTY_CM = 120;
const SIM_FULL_CM = 20;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function parsePayload(text) {
  try {
    const data = JSON.parse(text);
    const level =
      data.levelPercent ?? data.level_percent ?? data.level ?? data.percent;
    const hasLevel = typeof level === 'number' && !Number.isNaN(level);
    // Firmware also publishes valid:false payloads (no stable level yet, stale data).
    if (!hasLevel && data.valid !== false) return null;
    return {
      levelPercent: hasLevel ? clamp(level, 0, 100) : null,
      distanceCm: typeof data.distanceCm === 'number' ? data.distanceCm : null,
      candidateDistanceCm:
        typeof data.candidateDistanceCm === 'number' ? data.candidateDistanceCm : null,
      waterHeightCm:
        typeof data.waterHeightCm === 'number' ? data.waterHeightCm : null,
      volumeLiter:
        typeof data.volumeLiter === 'number' ? data.volumeLiter : null,
      sensorEmptyCm:
        typeof data.sensorEmptyCm === 'number' ? data.sensorEmptyCm : null,
      sensorFullCm:
        typeof data.sensorFullCm === 'number' ? data.sensorFullCm : null,
      valid: data.valid !== false,
      stale: data.stale === true,
      quality: typeof data.quality === 'string' ? data.quality : null,
      qualityScore: typeof data.qualityScore === 'number' ? data.qualityScore : null,
      spreadCm: typeof data.spreadCm === 'number' ? data.spreadCm : null,
      firmwareVersion:
        typeof data.firmwareVersion === 'string' ? data.firmwareVersion : null,
      levelState: typeof data.levelState === 'string' ? data.levelState : null,
      sensorHealth:
        typeof data.sensorHealth === 'string' ? data.sensorHealth : null,
      tankCapacityLiters:
        typeof data.tankCapacityLiters === 'number' ? data.tankCapacityLiters : null,
      vinMv: typeof data.vinMv === 'number' ? data.vinMv : null,
      vbatMv: typeof data.vbatMv === 'number' ? data.vbatMv : null,
      chipTempC: typeof data.chipTempC === 'number' ? data.chipTempC : null,
      tempC: typeof data.tempC === 'number' ? data.tempC : null,
      bootCount: typeof data.bootCount === 'number' ? data.bootCount : null,
      brownoutCount:
        typeof data.brownoutCount === 'number' ? data.brownoutCount : null,
      wdtCount: typeof data.wdtCount === 'number' ? data.wdtCount : null,
      panicCount: typeof data.panicCount === 'number' ? data.panicCount : null,
      resetReason:
        typeof data.resetReason === 'string' ? data.resetReason : null,
      uptimeMs: typeof data.uptimeMs === 'number' ? data.uptimeMs : null,
      epochSec: typeof data.epochSec === 'number' ? data.epochSec : null,
      ntpSynced: data.ntpSynced === true,
      device: typeof data.device === 'string' ? data.device : 'esp32-toren-01',
    };
  } catch {
    const n = Number(text);
    return Number.isNaN(n)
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
};

function TankGauge({ levelPercent }) {
  const pct = levelPercent == null ? 0 : clamp(levelPercent, 0, 100);
  const top = 255 - (pct / 100) * 205; // inner tank: y 50..255
  return (
    <svg className="tank-svg" viewBox="0 0 200 280" role="img" aria-label={`Level air ${pct.toFixed(0)} persen`}>
      <defs>
        <clipPath id="tankClip">
          <rect x="42" y="38" width="116" height="222" rx="14" />
        </clipPath>
        <linearGradient id="waterGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#64B5FF" />
          <stop offset="100%" stopColor="#007AFF" />
        </linearGradient>
      </defs>

      {/* lid + sensor mounted under it, facing down at the surface */}
      <path d="M66 36 L82 16 H118 L134 36 Z" className="tank-lid" />
      <rect x="89" y="30" width="22" height="14" rx="4" className="tank-sensor" />
      <line x1="100" y1="44" x2="100" y2={top} className="tank-beam" strokeDasharray="3 4" />

      <rect x="38" y="34" width="124" height="230" rx="16" className="tank-shell" />
      <g clipPath="url(#tankClip)">
        <g className="tank-water-group" style={{ transform: `translateY(${top - 50}px)` }}>
          <rect x="42" y="50" width="116" height="215" fill="url(#waterGrad)" className="tank-water" />
          <path
            className="tank-wave"
            d="M36 52 Q58 45 80 52 T124 52 T168 52 L168 60 L36 60 Z"
          />
          <ellipse cx="100" cy="50" rx="58" ry="5" className="tank-surface" />
        </g>
        <rect x="52" y="46" width="13" height="204" rx="6.5" className="tank-highlight" />
      </g>

      {[0, 25, 50, 75, 100].map((v) => {
        const y = 255 - (v / 100) * 205;
        return (
          <g key={v} className="tank-tick">
            <line x1="162" y1={y} x2="170" y2={y} />
            <text x="174" y={y + 4}>{v}</text>
          </g>
        );
      })}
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

const Tank3D = lazy(() => import('./components/Tank3D.jsx'));
const Tank3DPage = lazy(() => import('./pages/Tank3DPage.jsx'));
const UltrasonicTestPage = lazy(() => import('./pages/UltrasonicTestPage.jsx'));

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
  const [connection, setConnection] = useState(MQTT_WS_URL ? 'connecting' : 'simulated');
  const [range, setRange] = useState('live');
  const [logs, setLogs] = useState([]);
  const [logFilter, setLogFilter] = useState('ALL');
  const [logQuery, setLogQuery] = useState('');
  const [logCopied, setLogCopied] = useState(false);
  const [logPaused, setLogPaused] = useState(false);
  const logPausedRef = useRef(false);
  const logViewportRef = useRef(null);
  const [usbConnected, setUsbConnected] = useState(false);
  const [bridgeLink, setBridgeLink] = useState(false);
  const usbPortRef = useRef(null);
  const usbReaderRef = useRef(null);
  const usbWriterRef = useRef(null);
  const usbConnectedRef = useRef(false);
  const bridgeWsRef = useRef(null);
  const pendingCmdRef = useRef(null);  // perintah yang menunggu respons device (ack tracking)
  const [heroUnit, setHeroUnit] = useState('%');
  const [tank3dAutoRotate, setTank3dAutoRotate] = useState(true);
  const [localCapacity, setLocalCapacity] = useState(() => {
    const v = Number(localStorage.getItem('toren-capacity') || 0);
    return Number.isFinite(v) && v > 0 ? v : 0;
  });
  const [themeMode, setThemeMode] = useState(
    () => localStorage.getItem('toren-theme') || 'system',
  );
  const [notifyEnabled, setNotifyEnabled] = useState(
    () => localStorage.getItem('toren-notify') === '1',
  );
  const [deviceStatus, setDeviceStatus] = useState(MQTT_WS_URL ? 'unknown' : 'simulated');
  const [clockNow, setClockNow] = useState(() => new Date());
  const [otaOpen, setOtaOpen] = useState(false);
  const [otaPassword, setOtaPassword] = useState('');
  const [otaError, setOtaError] = useState('');
  const [latestRelease, setLatestRelease] = useState(null);
  const [popup, setPopup] = useState(null);  // {tone:'info'|'warn', title, message}
  const [editingCapacity, setEditingCapacity] = useState(false);
  const [capDraft, setCapDraft] = useState('');
  const [diameterDraft, setDiameterDraft] = useState('');
  const [bucketDraft, setBucketDraft] = useState('20');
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

  const simReadingRef = useRef(false);
  const bridgeManualCloseRef = useRef(false);
  const clearSimReadingIfPresent = () => {
    if (!simReadingRef.current) return;
    simReadingRef.current = false;
    setReading(null);
    setHistory([]);
  };

  const pushReading = (r) => {
    simReadingRef.current =
      typeof r?.firmwareVersion === 'string' && r.firmwareVersion.includes('-sim');
    const now = new Date();
    setReading(r);
    setReceivedAt(now);
    if (r.levelPercent != null) {
      setHistory((prev) => [...prev.slice(-599), { t: now.getTime(), level: r.levelPercent }]);
    }
  };

  const pushLogText = (text) => {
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
        (entry.tag === 'SENS' && pending.cmd === 'sensor');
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

  const toggleLogPaused = () => {
    setLogPaused((prev) => {
      logPausedRef.current = !prev;
      return !prev;
    });
  };

  useEffect(() => {
    const el = logViewportRef.current;
    if (el && !logPaused) el.scrollTop = el.scrollHeight;
  }, [logs, logFilter, logPaused]);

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
          if (on) clearSimReadingIfPresent();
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
    localStorage.setItem('toren-theme', themeMode);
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
    if (!MQTT_WS_URL) {
      // Simulation mode: lets the localhost UI be exercised before EMQX credentials exist.
      let level = 64;
      const tick = () => {
        // USB/bridge tersambung: bacaan simulasi berhenti total (tidak menimpa data asli).
        if (usbConnectedRef.current || bridgeWsRef.current) return;
        level = clamp(level + (Math.random() - 0.47) * 3.2, 6, 95);
        const distanceCm = SIM_EMPTY_CM - ((level / 100) * (SIM_EMPTY_CM - SIM_FULL_CM));
        pushReading({
          levelPercent: level,
          distanceCm,
          candidateDistanceCm: distanceCm,
          waterHeightCm: SIM_EMPTY_CM - distanceCm,
          volumeLiter: null,
          sensorEmptyCm: SIM_EMPTY_CM,
          sensorFullCm: SIM_FULL_CM,
          valid: true,
          stale: false,
          quality: 'good',
          qualityScore: 88,
          spreadCm: 0.42,
          firmwareVersion: '0.1.0-sim',
          levelState: level < 15 ? 'kritis' : level < 30 ? 'rendah' : level < 85 ? 'normal' : level < 95 ? 'hampir-penuh' : 'penuh',
          sensorHealth: 'ok',
          tankCapacityLiters: null,
          vinMv: 4990,
          vbatMv: 3870,
          chipTempC: 47.5,
          tempC: 28,
          bootCount: 12,
          brownoutCount: 1,
          wdtCount: 0,
          panicCount: 0,
          resetReason: 'POWERON',
          uptimeMs: Math.floor(performance.now()),
          epochSec: Math.floor(Date.now() / 1000),
          ntpSynced: false,
          device: 'esp32-toren-01',
        });
      };
      tick();
      const id = setInterval(tick, 1500);

      const simLogTexts = [
        '[000123][INFO ][BOOT ] ESP32 Toren Air v0.1.0-ota | Reset=POWERON heap=231240B',
        "[000456][INFO ][WIFI ] Terhubung ke 'Rumah-2.4G' | IP=192.168.1.42 RSSI=-54 dBm",
        '[000789][INFO ][MQTT ] Terhubung ke broker.emqxcloud.com:8883 (TLS=ya)',
        '[001120][DEBUG][SENS ] burst valid=15/15 inlier=14 rejected=1 kandidat=62.4cm stabil=62.1cm spread=0.38cm quality=excellent(93)',
        '[001450][INFO ][OTA  ] Sudah versi terbaru (rilis v0.1.0, berjalan 0.1.0).',
      ];
      let simLogIndex = 0;
      const logId = setInterval(() => {
        if (!usbConnectedRef.current && !bridgeWsRef.current) pushLogText(simLogTexts[simLogIndex % simLogTexts.length]);
        simLogIndex++;
      }, 3500);

      return () => {
        clearInterval(id);
        clearInterval(logId);
      };
    }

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

  const visibleLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return logs.filter((l) => {
      if (logFilter !== 'ALL' && l.level !== logFilter) return false;
      if (!q) return true;
      return `${l.level} ${l.tag} ${l.message}`.toLowerCase().includes(q);
    });
  }, [logs, logFilter, logQuery]);

  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(visibleLogs.map((l) => l.raw).join('\n'));
      setLogCopied(true);
      setTimeout(() => setLogCopied(false), 1500);
    } catch {
      // Clipboard unavailable (permissions); selection/copy manually remains possible.
    }
  };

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
      bridgeWsRef.current.send(JSON.stringify({ cmd }));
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
    pushLogText(`[${fakeUp()}][INFO ][CMD ] ${label} dijalankan (simulasi): ${cmd}`);
    registerPendingCmd(label, cmd);
    if (cmd.startsWith('ping')) {
      pushLogText(`[${fakeUp()}][INFO ][PONG ] up=${Math.floor(performance.now())}ms heap=198000B rssi=-54 dBm (simulasi)`);
    } else if (cmd === 'wifi status') {
      pushLogText(`[${fakeUp()}][INFO ][WIFI ] Status WiFi: terhubung ssid='Rumah-2.4G' ip=192.168.1.42 RSSI=-54 dBm CH=6 (simulasi)`);
    } else if (cmd === 'mqtt status') {
      pushLogText(`[${fakeUp()}][INFO ][MQTT ] Status MQTT: terhubung broker=broker.emqxcloud.com:8883 topik=${MQTT_TOPIC} (simulasi)`);
    } else if (cmd === 'sensor') {
      pushLogText(`[${fakeUp()}][DEBUG][SENS ] burst valid=15/15 inlier=14 kandidat=54.6cm kualitas=good(88) (simulasi)`);
    } else if (cmd === 'power') {
      pushLogText(`[${fakeUp()}][INFO ][PWR  ] Kelistrikan: input=5.01 V baterai=3.87 V suhu-chip=47.5C (simulasi)`);
    } else if (cmd.startsWith('volcal')) {
      pushLogText(`[${fakeUp()}][INFO ][VOL  ] Kalibrasi tuang (simulasi): ${cmd}`);
    } else if (cmd === 'ota') {
      const steps = [
        [350, `[${fakeUp()}][INFO ][OTA  ] Memeriksa GitHub Releases... (simulasi)`],
        [1100, `[${fakeUp()}][WARN ][OTA  ] Update tersedia: 0.1.0 -> 0.2.0 (simulasi)`],
        [1700, `[${fakeUp()}][INFO ][OTA  ] Mengunduh firmware dari GitHub Releases... (simulasi)`],
        [2400, `[${fakeUp()}][INFO ][OTA  ] Progres 25% (327680/1346900 byte) (simulasi)`],
        [3200, `[${fakeUp()}][INFO ][OTA  ] Progres 55% (720000/1346900 byte) (simulasi)`],
        [4000, `[${fakeUp()}][INFO ][OTA  ] Progres 85% (1110000/1346900 byte) (simulasi)`],
        [4600, `[${fakeUp()}][INFO ][OTA  ] Progres 100% (1346900/1346900 byte) (simulasi)`],
        [5200, `[${fakeUp()}][INFO ][OTA  ] Firmware baru tertulis utuh. Restart ke versi baru... (simulasi)`],
      ];
      steps.forEach(([delayMs, line]) => setTimeout(() => pushLogText(line), delayMs));
    }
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
    usbConnectedRef.current = false;
    setUsbConnected(false);
    try {
      await usbReaderRef.current?.cancel();
    } catch {
      // reader sudah selesai
    }
    try {
      usbReaderRef.current?.releaseLock();
    } catch {
      // lock sudah lepas
    }
    try {
      usbWriterRef.current?.releaseLock();
    } catch {
      // lock sudah lepas
    }
    try {
      await usbPortRef.current?.close();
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
      clearSimReadingIfPresent();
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
      localStorage.setItem('toren-notify', '0');
      return;
    }
    if ('Notification' in window) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        pushLogText(`[${fakeUp()}][WARN ][CMD ] Notifikasi browser ditolak izinnya.`);
        return;
      }
    }
    setNotifyEnabled(true);
    localStorage.setItem('toren-notify', '1');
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

  const downloadLogs = () => {
    const text = logs.map((l) => l.raw).join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `toren-log-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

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
        : key === 'no-echo'
          ? 'Sensor belum mendapat echo sama sekali.'
          : key === 'kritis'
            ? `Level KRITIS ${reading.levelPercent.toFixed(1)}%.`
            : key === 'hampir-penuh'
              ? `Level hampir penuh ${reading.levelPercent.toFixed(1)}%.`
              : `Level kembali normal (${prev} -> normal).`;
    pushLogText(`[${up}][WARN ][EVENT] ${msg}`);
    if (notifyEnabled && 'Notification' in window && Notification.permission === 'granted') {
      new Notification('Level Air Toren', { body: msg });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading]);

  const status = levelStatus(reading?.levelPercent ?? null);
  const displayStatus = reading?.stale
    ? { label: 'Data basi — sensor bermasalah', tone: 'red' }
    : reading && reading.valid === false
      ? { label: 'Sensor belum dapat echo', tone: 'red' }
      : status;
  const formatVolume = (v) =>
    v == null ? '— L' : v < 1 ? `${Math.round(v * 1000)} ml` : `${v.toFixed(v < 10 ? 1 : 0)} L`;
  const effectiveCapacity = localCapacity || reading?.tankCapacityLiters || 0;
  const effectiveVolume =
    reading?.volumeLiter ??
    (effectiveCapacity > 0 && reading?.levelPercent != null
      ? (reading.levelPercent / 100) * effectiveCapacity
      : null);
  // Diameter toren diturunkan dari kapasitas efektif + bentang kalibrasi
  // (invers rumus silinder di autoFromDiameter); null bila kapasitas belum diatur.
  const tankSpanCm = (reading?.sensorEmptyCm ?? 120) - (reading?.sensorFullCm ?? 20);
  const tankDiameterCm =
    effectiveCapacity > 0 && tankSpanCm > 2
      ? 2 * Math.sqrt((effectiveCapacity * 1000) / (Math.PI * tankSpanCm))
      : null;
  const goDashboard = () => {
    navigate(VIEW_DASHBOARD);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.getElementById('ringkasan')?.scrollIntoView({ behavior: 'auto' });
    }));
  };
  const heroValue =
    heroUnit === 'cm'
      ? reading?.waterHeightCm != null
        ? `${reading.waterHeightCm.toFixed(1)} cm`
        : '-- cm'
      : heroUnit === 'L'
        ? effectiveVolume != null
          ? formatVolume(effectiveVolume)
          : '-- L'
        : reading?.levelPercent != null
          ? `${reading.levelPercent.toFixed(1)}%`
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
    setCapDraft(effectiveCapacity ? String(Math.round(effectiveCapacity)) : '');
    setDiameterDraft('');
    setEditingCapacity(true);
  };

  const autoFromDiameter = () => {
    const d = Number(diameterDraft);
    const span = (reading?.sensorEmptyCm ?? 120) - (reading?.sensorFullCm ?? 20);
    if (!Number.isFinite(d) || d < 30 || d > 300 || span <= 2) {
      setPopup({
        tone: 'warn',
        title: 'Diameter tidak valid',
        message: 'Isi diameter toren 30–300 cm. Bila ragu, ukur kelilingnya dengan tali lalu bagi 3,14.',
      });
      return;
    }
    const liters = Math.PI * (d / 2) * (d / 2) * span / 1000;
    setCapDraft(String(Math.round(liters)));
  };

  const commitCapacity = (raw) => {
    setEditingCapacity(false);
    const text = String(raw).trim();
    if (text === '') {
      if (localCapacity) {
        setLocalCapacity(0);
        localStorage.setItem('toren-capacity', '0');
        setPopup({
          tone: 'info',
          title: 'Kapasitas direset',
          message: 'Estimasi volume lokal dimatikan. Nilai dari perangkat (bila ada) akan dipakai lagi.',
        });
      }
      return;
    }
    const v = Number(text);
    if (!Number.isFinite(v) || v <= 0 || v > 100000) {
      setPopup({
        tone: 'warn',
        title: 'Kapasitas tidak valid',
        message: 'Isi kapasitas toren antara 1 sampai 100.000 liter, atau kosongkan untuk mereset.',
      });
      return;
    }
    const rounded = Math.round(v * 100) / 100;
    const changed = rounded !== Math.round((localCapacity || 0) * 100) / 100;
    setLocalCapacity(rounded);
    localStorage.setItem('toren-capacity', String(rounded));
    if (changed) {
      setPopup({
        tone: 'info',
        title: 'Kapasitas diperbarui',
        message: `Kapasitas toren lokal sekarang ${formatVolume(rounded)}. Estimasi volume dihitung ulang dari persen level.`,
      });
    }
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
  const otaSuccess = otaLogs.some((l) => /tertulis utuh|Restart ke versi baru/i.test(l.message));
  const otaFailureLog = [...otaLogs].reverse().find(
    (l) =>
      (l.level === 'WARN' || l.level === 'ERROR') &&
      /gagal|tidak lengkap|tidak ditemukan|tidak dikenali|tidak diketahui|tidak terkirim|HTTP \d|begin gagal|write gagal|end gagal/i.test(
        l.message,
      ),
  );
  const otaTimedOut =
    otaProgressOpen && !otaSuccess && !otaFailureLog && otaStartedAt > 0 && clockNow.getTime() - otaStartedAt > 60000;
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

  const connLabel = {
    simulated: 'Simulasi',
    connecting: 'Menghubungkan…',
    connected: 'Terhubung',
    disconnected: 'Terputus',
    error: 'Error koneksi',
  }[connection];

  const fmt = (v, suffix = '') => (v == null ? '—' : `${v.toFixed(1)} ${suffix}`.trim());

  return (
    <div className="app-shell">
      <header className="navbar">
        <div className="nav-left">
          <div className="traffic-lights" aria-hidden="true">
            <span className="tl red" /><span className="tl yellow" /><span className="tl green" />
          </div>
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
          <a href="#riwayat" className="nav-link">{Icons.chart}<span>Riwayat</span></a>
          <a href="#logserial" className="nav-link">{Icons.terminal}<span>Log Serial</span></a>
          <a href="#perangkat" className="nav-link">{Icons.cpu}<span>Perangkat</span></a>
          <a href="#/3d" className={`nav-link${view === VIEW_TANK3D ? ' active' : ''}`} aria-current={view === VIEW_TANK3D ? 'page' : undefined}>{Icons.droplet}<span>Tangki 3D</span></a>
          <a href="#/ultrasonic" className={`nav-link${view === VIEW_ULTRASONIC ? ' active' : ''}`} aria-current={view === VIEW_ULTRASONIC ? 'page' : undefined}>{Icons.waves}<span>Uji Ultrasonik</span></a>
        </nav>

        <div className="nav-right">
          <span className="nav-topic mono-sm">{MQTT_TOPIC}</span>
          <span className="nav-clock mono-sm" aria-label="Jam lokal">
            {clockNow.toLocaleTimeString('id-ID')}
          </span>
          {MQTT_WS_URL && (
            <div className={`status-pill device-${deviceStatus}`} role="status" title="Status perangkat (LWT)">
              <span className="status-dot" />
              {deviceStatus === 'online' ? 'Perangkat online' : deviceStatus === 'offline' ? 'Perangkat offline' : 'Perangkat ?'}
            </div>
          )}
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
          <span className={`env-badge ${APP_ENV_LABEL.toLowerCase()}`} title={IS_DEV_SERVER ? 'Development — localhost, MQTT mati (simulasi)' : 'Production'}>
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
          <div className={`status-pill ${connection}`} role="status">
            <span className="status-dot" />
            {connLabel}
          </div>
        </div>
        <h1 className="sr-only">Level Air Toren</h1>
      </header>

      {isPageView(view) ? (
        <>
          {view === VIEW_TANK3D ? (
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
                    levelPercent={reading?.levelPercent ?? null}
                    distanceCm={reading?.distanceCm ?? null}
                    sensorEmptyCm={reading?.sensorEmptyCm ?? 120}
                    sensorFullCm={reading?.sensorFullCm ?? 20}
                    valid={reading ? reading.valid : undefined}
                    stale={reading?.stale ?? false}
                    quality={reading?.quality ?? null}
                    volumeLiter={effectiveVolume ?? null}
                    tankCapacityLiters={effectiveCapacity || null}
                    diameterCm={tankDiameterCm}
                    autoRotate={tank3dAutoRotate}
                    onBack={goDashboard}
                    envLabel={APP_ENV_LABEL}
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
                  levelPercent={reading?.levelPercent ?? null}
                  sensorEmptyCm={reading?.sensorEmptyCm ?? 120}
                  sensorFullCm={reading?.sensorFullCm ?? 20}
                  valid={reading ? reading.valid : undefined}
                  stale={reading?.stale ?? false}
                  quality={reading?.quality ?? null}
                  volumeLiter={effectiveVolume ?? null}
                  tankCapacityLiters={effectiveCapacity || null}
                  diameterCm={tankDiameterCm}
                  tempC={reading?.tempC ?? null}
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
      <main className="main">

        <section id="ringkasan" className="hero-grid" aria-label="Ringkasan level">
          <div className="card level-card">
            <div className="level-top-row">
              <div className="eyebrow">Level Air</div>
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
            <div className="large-percent">{heroValue}</div>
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
            </div>

            <div className="level-fill" aria-hidden="true">
              <div
                className={`level-fill-bar tone-${displayStatus.tone}${reading?.stale ? ' is-stale' : ''}`}
                style={{ width: `${reading?.levelPercent ?? 0}%` }}
              />
            </div>
            <div className="level-ticks" aria-hidden="true">
              <span>0</span><span>25</span><span>50</span><span>75</span><span>100</span>
            </div>

            {reading?.qualityScore != null && (
              <div className="quality-row">
                <span>Kualitas sensor</span>
                <div className="quality-meter" aria-hidden="true">
                  <div style={{ width: `${reading.qualityScore}%` }} />
                </div>
                <span className="quality-score">
                  {reading.quality} ({reading.qualityScore})
                </span>
              </div>
            )}

          </div>

          <div className="card tank-card">
            <TankGauge levelPercent={reading?.levelPercent ?? null} />
          </div>
        </section>

        <section className="card tank3d-card" aria-label="Visualisasi 3D toren dan jangkauan ultrasonik">
          <div className="card-header">
            <h2>Visualisasi Toren 3D</h2>
            <div className="header-actions">
              <button
                type="button"
                className={`pill-btn small${tank3dAutoRotate ? ' usb-on' : ''}`}
                aria-pressed={tank3dAutoRotate}
                onClick={() => setTank3dAutoRotate((v) => !v)}
                title="Putar kamera otomatis mengelilingi toren (seret untuk memutar manual)"
              >
                Putar otomatis
              </button>
            </div>
          </div>
          {WEBGL2_OK ? (
            <Tank3DErrorBoundary
              fallback={
                <div className="secondary-text">
                  Visualisasi 3D gagal dimuat di perangkat ini. Gauge 2D di atas tetap menampilkan level,
                  jarak, dan volume.
                </div>
              }
            >
              <Suspense fallback={<div className="secondary-text">Memuat visualisasi 3D…</div>}>
                <Tank3D
                  levelPercent={reading?.levelPercent ?? null}
                  distanceCm={reading?.distanceCm ?? null}
                  sensorEmptyCm={reading?.sensorEmptyCm ?? 120}
                  sensorFullCm={reading?.sensorFullCm ?? 20}
                  valid={reading ? reading.valid : undefined}
                  stale={reading?.stale ?? false}
                  quality={reading?.quality ?? null}
                  volumeLiter={effectiveVolume ?? null}
                  tankCapacityLiters={effectiveCapacity || null}
                  diameterCm={tankDiameterCm}
                  autoRotate={tank3dAutoRotate}
                />
              </Suspense>
            </Tank3DErrorBoundary>
          ) : (
            <div className="secondary-text">
              Visualisasi 3D tidak tersedia — browser/perangkat ini tidak mendukung WebGL2. Gauge 2D di atas
              tetap menampilkan level, jarak, dan volume.
            </div>
          )}
          <p className="secondary-text">
            Seret untuk memutar · gulir/cubit untuk zoom. Cone biru = pancaran HC-SR04 dari tutup toren; jarak
            ultrasonik (cm) diukur dari sensor ke permukaan air — zona buta &lt; 2 cm, maksimum 400 cm.
            Diameter toren pada model diperkirakan dari kapasitas yang diatur (bila ada).
          </p>
        </section>

        <section className="card grouped stats-section" aria-label="Detail pengukuran">
          <div className="group-row">
            <span className="row-icon blue">{Icons.ruler}</span>
            <span className="row-label">Jarak sensor</span>
            <span className="row-value">{fmt(reading?.distanceCm, 'cm')}</span>
          </div>
          <div className="group-row">
            <span className="row-icon teal">{Icons.waves}</span>
            <span className="row-label">Tinggi air</span>
            <span className="row-value">{fmt(reading?.waterHeightCm, 'cm')}</span>
          </div>
          <div className="group-row">
            <span className="row-icon purple">{Icons.droplet}</span>
            <span className="row-label">Volume</span>
            <button
              type="button"
              className="row-value cap-edit-btn"
              title="Klik untuk mengubah kapasitas toren (bisa dikoreksi kapan saja)"
              aria-label="Ubah kapasitas toren"
              onClick={openCapacityEditor}
            >
              {effectiveVolume != null ? formatVolume(effectiveVolume) : '— L'}
              <span className="cap-edit-icon" aria-hidden="true">{Icons.edit}</span>
            </button>
          </div>
          <div className="group-row last">
            <span className="row-icon orange">{Icons.clock}</span>
            <span className="row-label">Uptime alat</span>
            <span className="row-value">{formatUptime(reading?.uptimeMs)}</span>
          </div>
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

        <section id="logserial" className="card log-card" aria-label="Log serial ESP32">
          <div className="log-head">
            <div className="log-title-row">
              <h2>Log Serial</h2>
              <span className="secondary-text log-topic">{MQTT_LOG_TOPIC}</span>
            </div>
            <div className="log-controls">
              {(USB_SUPPORTED || IS_DEV_SERVER) && (
                <button
                  type="button"
                  className={`pill-btn${usbConnected ? ' usb-on' : ''}`}
                  onClick={usbConnected || bridgeLink ? disconnectUsb : connectUsb}
                  title={
                    bridgeLink && !usbConnected
                      ? 'Bridge USB lokal terhubung, ESP belum tercolok — klik untuk memutus bridge'
                      : 'Hubungkan dashboard ke log USB ESP32 (bridge lokal / Web Serial Chrome/Edge)'
                  }
                >
                  {usbConnected
                    ? 'USB Terhubung'
                    : bridgeLink
                      ? 'USB Bridge (menunggu ESP)'
                      : 'Hubungkan USB'}
                </button>
              )}
              <label className="log-search">
                {Icons.search}
                <input
                  type="search"
                  value={logQuery}
                  onChange={(e) => setLogQuery(e.target.value)}
                  placeholder="Cari log…"
                  aria-label="Cari isi log"
                />
              </label>
              <div className="segmented" role="tablist" aria-label="Filter level log">
                {[
                  ['ALL', 'Semua'],
                  ['INFO', 'Info'],
                  ['WARN', 'Warn'],
                  ['ERROR', 'Error'],
                  ['DEBUG', 'Debug'],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={logFilter === key}
                    className={logFilter === key ? 'selected' : ''}
                    onClick={() => setLogFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button type="button" className="pill-btn" onClick={toggleLogPaused}>
                {logPaused ? 'Lanjut' : 'Jeda'}
              </button>
              <button type="button" className={`pill-btn${logCopied ? ' copied' : ''}`} onClick={copyLogs}>
                {logCopied ? 'Disalin' : 'Salin'}
              </button>
              <button type="button" className="pill-btn" onClick={downloadLogs}>
                Unduh
              </button>
              <button type="button" className="pill-btn" onClick={() => setLogs([])}>
                Bersih
              </button>
              <span className="cmd-sep" aria-hidden="true" />
              <button type="button" className="pill-btn cmd-btn" onClick={() => deviceCommand('Ping', 'ping dari-dashboard')}>
                Ping
              </button>
              <button type="button" className="pill-btn cmd-btn" onClick={() => deviceCommand('Cek WiFi', 'wifi status')}>
                Cek WiFi
              </button>
              <button type="button" className="pill-btn cmd-btn" onClick={() => deviceCommand('Cek MQTT', 'mqtt status')}>
                Cek MQTT
              </button>
              <button type="button" className="pill-btn cmd-btn" onClick={() => deviceCommand('Cek listrik', 'power')}>
                Listrik
              </button>
              <button type="button" className="pill-btn cmd-btn" onClick={() => deviceCommand('Ukur sensor', 'sensor')}>
                Sensor
              </button>
              <button
                type="button"
                className="pill-btn cmd-btn ota-btn"
                onClick={() => {
                  setOtaError('');
                  setOtaPassword('');
                  setOtaOpen(true);
                }}
              >
                {Icons.update} OTA
              </button>
            </div>
          </div>

          <div className="log-viewport" ref={logViewportRef} aria-live="polite">
            {visibleLogs.length === 0 ? (
              <div className="log-empty">Belum ada log. Log boot ESP32 muncul di sini setelah MQTT terhubung.</div>
            ) : (
              visibleLogs.map((entry, i) => (
                <div className="log-row" key={`${entry.receivedAt.getTime()}-${i}`}>
                  <span className="log-time">{entry.receivedAt.toLocaleTimeString('id-ID')}</span>
                  <span className={`log-level level-${entry.level.toLowerCase()}`}>{entry.level}</span>
                  <span className="log-tag">{entry.tag}</span>
                  <span className="log-msg">{entry.message}</span>
                </div>
              ))
            )}
          </div>
          <p className="secondary-text log-note">
            Serial USB 115200 · web LAN <span className="mono-sm">/logs</span> · MQTT <span className="mono-sm">{MQTT_LOG_TOPIC}</span>
          </p>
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

        {editingCapacity && (
          <div className="sheet-backdrop" onClick={() => setEditingCapacity(false)}>
            <div
              className="sheet cap-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Atur kapasitas toren"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sheet-icon">{Icons.droplet}</div>
              <h2>Kapasitas Toren</h2>
              <p className="sheet-text">
                Volume sekarang:{' '}
                <b>{effectiveVolume != null ? formatVolume(effectiveVolume) : 'belum diketahui'}</b>
                {effectiveCapacity > 0 ? ` (kapasitas ${formatVolume(effectiveCapacity)})` : ''}
                <br />
                Pilih preset, hitung dari diameter, atau kalibrasi tuang bertingkat — bisa dikoreksi kapan saja.
              </p>

              <label className="cap-label" htmlFor="cap-input">Kapasitas (liter)</label>
              <input
                id="cap-input"
                type="number"
                min="0.25"
                step="0.25"
                value={capDraft}
                onChange={(e) => setCapDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitCapacity(capDraft);
                }}
                placeholder="cth 1000"
                autoFocus
              />
              <div className="cap-presets" role="group" aria-label="Preset kapasitas toren umum">
                {[0.25, 500, 750, 1000, 1250, 1500, 2000, 3000, 4000].map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`pill-btn small cap-preset${Number(capDraft) === p ? ' selected' : ''}`}
                    onClick={() => setCapDraft(String(p))}
                  >
                    {p < 1 ? '250 ml' : `${p} L`}
                  </button>
                ))}
              </div>

              <div className="cap-auto-box">
                <div className="cap-auto-title">Hitung otomatis dari diameter</div>
                <div className="cap-auto-row">
                  <input
                    type="number"
                    min="30"
                    max="300"
                    value={diameterDraft}
                    onChange={(e) => setDiameterDraft(e.target.value)}
                    placeholder="Diameter cm (cth 90)"
                    aria-label="Diameter toren dalam sentimeter"
                  />
                  <button type="button" className="pill-btn" onClick={autoFromDiameter}>
                    Auto
                  </button>
                </div>
                <p className="cap-note">
                  π·r²·rentang kalibrasi ({reading?.sensorEmptyCm ?? 120}−{reading?.sensorFullCm ?? 20} cm).
                  Estimasi silinder; bentuk toren asli agak mengerucut (±10%).
                </p>
              </div>

              <div className="cap-auto-box">
                <div className="cap-auto-title">Paling akurat: kalibrasi tuang bertingkat</div>
                <p className="cap-note">
                  Tuang air per ember, alat mencatat jarak↔liter sendiri. Tanpa perlu tahu kapasitas/diameter.
                  Progresnya terlihat di panel Log Serial.
                </p>
                <div className="cap-auto-row">
                  <input
                    type="number"
                    min="1"
                    max="200"
                    value={bucketDraft}
                    onChange={(e) => setBucketDraft(e.target.value)}
                    placeholder="Liter per ember"
                    aria-label="Liter per ember untuk kalibrasi tuang"
                  />
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => deviceCommand('Kalibrasi tuang mulai', `volcal start ${Number(bucketDraft) || 20}`)}
                  >
                    Mulai
                  </button>
                  <button type="button" className="pill-btn" onClick={() => deviceCommand('Catat titik tuang', 'volcal add')}>
                    +1 Ember
                  </button>
                  <button type="button" className="pill-btn" onClick={() => deviceCommand('Selesai kalibrasi tuang', 'volcal done full')}>
                    Selesai
                  </button>
                </div>
              </div>

              <div className="sheet-actions">
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => {
                    setLocalCapacity(0);
                    localStorage.setItem('toren-capacity', '0');
                    setEditingCapacity(false);
                    setPopup({
                      tone: 'info',
                      title: 'Kapasitas lokal direset',
                      message: 'Estimasi volume dari browser dimatikan. Kapasitas dari perangkat akan dipakai bila ada.',
                    });
                  }}
                >
                  Reset lokal
                </button>
                <button type="button" className="pill-btn" onClick={() => setEditingCapacity(false)}>
                  Batal
                </button>
                <button type="button" className="pill-btn sheet-primary" onClick={() => commitCapacity(capDraft)}>
                  Simpan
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
