import { useEffect, useRef } from 'react';
import LogPanel from '../components/LogPanel.jsx';
import './threePages.css';

/** Halaman khusus log serial (#/log) — panel yang sama dengan kartu dashboard, layar penuh. */
export default function LogPage({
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
  onBack,
  envLabel,
  envOffline = false,
}) {
  const headingRef = useRef(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <main className="tp-page tp-log-page">
      <header className="tp-header">
        <button type="button" className="pill-btn tp-back" aria-label="Kembali ke Dashboard" onClick={onBack}>
          <span aria-hidden="true">←</span> <span className="tp-back-label">Dashboard</span>
        </button>
        <h1 ref={headingRef} tabIndex={-1} className="tp-title">
          Log Serial
        </h1>
        {envLabel ? <span className={`env-badge${envLabel === 'PROD' ? ' prod' : ''}${envOffline ? ' is-offline' : ''}`}>{envLabel}</span> : null}
      </header>

      <section className="card log-card tp-log-wrap" aria-label="Log serial ESP32 layar penuh">
        <LogPanel
          logs={logs}
          mqttLogTopic={mqttLogTopic}
          usbSupported={usbSupported}
          isDevServer={isDevServer}
          usbConnected={usbConnected}
          bridgeLink={bridgeLink}
          onConnectUsb={onConnectUsb}
          onDisconnectUsb={onDisconnectUsb}
          onCommand={onCommand}
          onOpenOta={onOpenOta}
          onPausedChange={onPausedChange}
          onClearLogs={onClearLogs}
        />
      </section>
    </main>
  );
}
