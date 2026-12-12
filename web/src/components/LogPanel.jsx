import { useEffect, useMemo, useRef, useState } from 'react';

// Panel log serial bersama: dipakai kartu Log Serial di dashboard dan
// halaman khusus #/log. State filter/cari/jeda lokal; jeda disinkronkan ke
// App lewat onPausedChange (pushLogText membaca logPausedRef di App).
const SearchIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="6.5" />
    <path d="M16 16l4.5 4.5" />
  </svg>
);

const UpdateIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v10M8 9.5l4 4 4-4" />
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
  </svg>
);

export default function LogPanel({
  logs = [],
  mqttLogTopic = 'toren/log',
  usbSupported = false,
  isDevServer = false,
  usbConnected = false,
  bridgeLink = false,
  onConnectUsb,
  onDisconnectUsb,
  onCommand,
  onOpenOta,
  onPausedChange,
  onClearLogs,
}) {
  const [logFilter, setLogFilter] = useState('ALL');
  const [logQuery, setLogQuery] = useState('');
  const [logCopied, setLogCopied] = useState(false);
  const [logPaused, setLogPaused] = useState(false);
  const viewportRef = useRef(null);

  const visibleLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return logs.filter((l) => {
      if (logFilter !== 'ALL' && l.level !== logFilter) return false;
      if (!q) return true;
      return `${l.level} ${l.tag} ${l.message}`.toLowerCase().includes(q);
    });
  }, [logs, logFilter, logQuery]);

  useEffect(() => {
    const el = viewportRef.current;
    if (el && !logPaused) el.scrollTop = el.scrollHeight;
  }, [visibleLogs, logPaused]);

  // Sinkronkan ref pause App saat mount: panel baru selalu mulai tidak-pause,
  // jadi ref App harus direset agar gate log tidak macet dari instance lama.
  useEffect(() => {
    onPausedChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleLogPaused = () => {
    setLogPaused((prev) => {
      const next = !prev;
      onPausedChange?.(next);
      return next;
    });
  };

  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(visibleLogs.map((l) => l.raw).join('\n'));
      setLogCopied(true);
      setTimeout(() => setLogCopied(false), 1500);
    } catch {
      // Clipboard unavailable (permissions); selection/copy manually remains possible.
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

  return (
    <>
      <div className="log-head">
        <div className="log-title-row">
          <h2>Log Serial</h2>
          <span className="secondary-text log-topic">{mqttLogTopic}</span>
        </div>
        <div className="log-controls">
          {(usbSupported || isDevServer) && (
            <button
              type="button"
              className={`pill-btn${usbConnected ? ' usb-on' : ''}`}
              onClick={usbConnected || bridgeLink ? onDisconnectUsb : onConnectUsb}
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
            {SearchIcon}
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
          <button type="button" className="pill-btn" onClick={() => onClearLogs?.()}>
            Bersih
          </button>
          <span className="cmd-sep" aria-hidden="true" />
          <button type="button" className="pill-btn cmd-btn" onClick={() => onCommand?.('Ping', 'ping dari-dashboard')}>
            Ping
          </button>
          <button type="button" className="pill-btn cmd-btn" onClick={() => onCommand?.('Cek WiFi', 'wifi status')}>
            Cek WiFi
          </button>
          <button type="button" className="pill-btn cmd-btn" onClick={() => onCommand?.('Cek MQTT', 'mqtt status')}>
            Cek MQTT
          </button>
          <button type="button" className="pill-btn cmd-btn" onClick={() => onCommand?.('Cek listrik', 'power')}>
            Listrik
          </button>
          <button type="button" className="pill-btn cmd-btn" onClick={() => onCommand?.('Ukur sensor', 'sensor')}>
            Sensor
          </button>
          <button type="button" className="pill-btn cmd-btn ota-btn" onClick={() => onOpenOta?.()}>
            {UpdateIcon} OTA
          </button>
        </div>
      </div>

      <div className="log-viewport" ref={viewportRef} aria-live="polite">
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
        Serial USB 115200 · web LAN <span className="mono-sm">/logs</span> · MQTT <span className="mono-sm">{mqttLogTopic}</span>
      </p>
    </>
  );
}
