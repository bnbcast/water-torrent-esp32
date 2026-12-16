import { useEffect, useRef, useState } from 'react';
import UltrasonicBench3D from '../components/UltrasonicBench3D.jsx';
import HudCards from '../components/HudCards.jsx';
import { formatCm, waterDistanceCm } from '../components/tank3dMath.js';
import { clampManualCm, echoTimeUs, SWEEP_SETPOINTS } from '../lib/ultrasonicTestMath.js';
import './threePages.css';

/** Next sweep setpoint strictly above currentCm, wrapping to the first. */
function nextSweepSetpoint(currentCm) {
  const idx = SWEEP_SETPOINTS.findIndex((v) => v > currentCm);
  if (idx === -1) return SWEEP_SETPOINTS[0] ?? currentCm;
  return SWEEP_SETPOINTS[idx];
}

export default function UltrasonicTestPage({
  distanceCm = null,
  measuredCm = null,
  sensorView = null,
  levelPercent = null,
  sensorEmptyCm = 120,
  sensorFullCm = 20,
  valid = true,
  stale = false,
  quality = null,
  volumeLiter = null,
  remainingLiter = null,
  tankCapacityLiters = null,
  diameterCm = null,
  tempC = null,
  onBack,
  envLabel,
  envOffline = false,
}) {
  const headingRef = useRef(null);
  const sweepIntervalRef = useRef(null);
  const [mode, setMode] = useState('live');
  const [manualCm, setManualCm] = useState(120);
  const [pingSignal, setPingSignal] = useState(0);
  const [sweeping, setSweeping] = useState(false);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // Sweep: step the manual target through SWEEP_SETPOINTS every 1.6 s.
  // Cleanup runs both when sweeping stops and on unmount.
  useEffect(() => {
    if (!sweeping) return undefined;
    sweepIntervalRef.current = setInterval(() => {
      setManualCm((prev) => nextSweepSetpoint(prev));
      setPingSignal((signal) => signal + 1);
    }, 1600);
    return () => {
      clearInterval(sweepIntervalRef.current);
      sweepIntervalRef.current = null;
    };
  }, [sweeping]);

  const selectMode = (nextMode) => {
    setMode(nextMode);
    if (nextMode === 'live') setSweeping(false);
  };

  const handleManualChange = (e) => {
    setSweeping(false);
    const next = clampManualCm(Number(e.target.value));
    setManualCm(next ?? 120);
  };

  const handlePing = () => {
    setPingSignal((signal) => signal + 1);
  };

  const toggleSweep = () => {
    if (!sweeping) setMode('manual');
    setSweeping((value) => !value);
  };

  const liveSensorCm = Number.isFinite(measuredCm) ? measuredCm : distanceCm;
  const effectiveCm =
    mode === 'manual'
      ? manualCm
      : waterDistanceCm({ levelPercent, distanceCm: liveSensorCm, sensorEmptyCm, sensorFullCm });
  const echoUs = echoTimeUs(effectiveCm, tempC);
  const echoText = echoUs == null ? '—' : `${Math.round(echoUs).toLocaleString('id-ID')} µs`;
  const tempText = Number.isFinite(tempC) ? `${tempC.toFixed(1).replace('.', ',')} °C` : null;

  return (
    <main className="tp-page">
      <header className="tp-header">
        <button type="button" className="pill-btn tp-back" aria-label="Kembali ke Dashboard" onClick={onBack}>
          <span aria-hidden="true">←</span> <span className="tp-back-label">Dashboard</span>
        </button>
        <h1 ref={headingRef} tabIndex={-1} className="tp-title">
          Uji Ultrasonik
        </h1>
        {envLabel ? <span className={`env-badge${envLabel === 'PROD' ? ' prod' : ''}${envOffline ? ' is-offline' : ''}`}>{envLabel}</span> : null}
      </header>

      <div className="tp-controls">
        <div className="tp-mode-seg" role="group" aria-label="Mode jarak">
          <button
            type="button"
            aria-pressed={mode === 'live'}
            className={mode === 'live' ? 'selected' : ''}
            onClick={() => selectMode('live')}
          >
            Live dari sensor
          </button>
          <button
            type="button"
            aria-pressed={mode === 'manual'}
            className={mode === 'manual' ? 'selected' : ''}
            onClick={() => selectMode('manual')}
          >
            Manual
          </button>
        </div>

        <div className="tp-slider-row">
          <input
            type="range"
            min={10}
            max={400}
            step={1}
            aria-label="Jarak target uji (cm)"
            aria-valuetext={`${manualCm} sentimeter`}
            disabled={mode !== 'manual'}
            value={manualCm}
            onChange={handleManualChange}
          />
          <span>{formatCm(manualCm)}</span>
        </div>

        <button type="button" className="pill-btn small" onClick={handlePing}>
          Ping
        </button>
        <button
          type="button"
          className={`pill-btn small${sweeping ? ' usb-on' : ''}`}
          aria-pressed={sweeping}
          onClick={toggleSweep}
        >
          Sweep
        </button>
      </div>

      <UltrasonicBench3D
        distanceCm={liveSensorCm}
        testDistanceCm={mode === 'manual' ? manualCm : null}
        levelPercent={levelPercent}
        sensorEmptyCm={sensorEmptyCm}
        sensorFullCm={sensorFullCm}
        valid={mode === 'manual' ? true : valid}
        stale={mode === 'manual' ? false : stale}
        pingSignal={pingSignal}
        autoRotate={false}
        className=""
      />

      <div className="tp-cards">
        <div className="tp-card">
          <span className="tp-card-label">Waktu gema (echo)</span>
          <span className="tp-card-value">{echoText}</span>
          <span className="tp-card-note">
            {Number.isFinite(effectiveCm)
              ? `Jarak efektif ${formatCm(effectiveCm)}`
              : 'Belum ada jarak'}
            {tempText ? ` · suhu ${tempText}` : ''}
          </span>
        </div>
      </div>

      <HudCards
        distanceCm={effectiveCm}
        measuredCm={mode === 'manual' ? effectiveCm : measuredCm}
        sensorView={mode === 'manual' ? null : sensorView}
        levelPercent={mode === 'manual' ? null : levelPercent}
        sensorEmptyCm={sensorEmptyCm}
        sensorFullCm={sensorFullCm}
        valid={mode === 'manual' ? true : valid}
        stale={mode === 'manual' ? false : stale}
        quality={mode === 'manual' ? null : quality}
        volumeLiter={mode === 'manual' ? null : volumeLiter}
        remainingLiter={mode === 'manual' ? null : remainingLiter}
        tankCapacityLiters={mode === 'manual' ? null : tankCapacityLiters}
        diameterCm={mode === 'manual' ? null : diameterCm}
      />

      <p className="secondary-text tp-hint">
        Seret untuk memutar (orbit) · gulir/cubit untuk zoom. Mode Manual memindahkan papan target ke
        jarak uji yang diatur slider; Ping memancarkan satu pulsa ultrasonik, Sweep menyapu jarak uji
        tiap 1,6 detik. Waktu gema adalah waktu tempuh pulang-pergi bunyi ke target dan kembali.
      </p>
    </main>
  );
}
