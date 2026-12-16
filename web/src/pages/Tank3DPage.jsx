import { useEffect, useRef, useState } from 'react';
import Tank3D from '../components/Tank3D.jsx';
import HudCards from '../components/HudCards.jsx';
import './threePages.css';

export default function Tank3DPage({
  levelPercent = null,
  distanceCm = null,
  measuredCm = null,
  sensorView = null,
  sensorEmptyCm = 120,
  sensorFullCm = 20,
  valid = true,
  stale = false,
  quality = null,
  volumeLiter = null,
  remainingLiter = null,
  tankCapacityLiters = null,
  diameterCm = null,
  heightCm = null,
  autoRotate = true,
  className = '',
  onBack,
  envLabel,
  envOffline = false,
}) {
  const headingRef = useRef(null);
  const [autoRotateOn, setAutoRotateOn] = useState(autoRotate);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <main className="tp-page">
      <header className="tp-header">
        <button type="button" className="pill-btn tp-back" aria-label="Kembali ke Dashboard" onClick={onBack}>
          <span aria-hidden="true">←</span> <span className="tp-back-label">Dashboard</span>
        </button>
        <h1 ref={headingRef} tabIndex={-1} className="tp-title">
          Tangki 3D
        </h1>
        {envLabel ? <span className={`env-badge${envLabel === 'PROD' ? ' prod' : ''}${envOffline ? ' is-offline' : ''}`}>{envLabel}</span> : null}
        <div className="header-actions tp-controls">
          <button
            type="button"
            className={`pill-btn small${autoRotateOn ? ' usb-on' : ''}`}
            aria-pressed={autoRotateOn}
            onClick={() => setAutoRotateOn((v) => !v)}
            title="Putar kamera otomatis mengelilingi toren (seret untuk memutar manual)"
          >
            Putar otomatis
          </button>
        </div>
      </header>

      <section className="tp-stage">
        <Tank3D
          levelPercent={levelPercent}
          distanceCm={distanceCm}
          sensorEmptyCm={sensorEmptyCm}
          sensorFullCm={sensorFullCm}
          valid={valid}
          stale={stale}
          quality={quality}
          volumeLiter={volumeLiter}
          tankCapacityLiters={tankCapacityLiters}
          diameterCm={diameterCm}
          heightCm={heightCm}
          autoRotate={autoRotateOn}
          className={className}
        />
      </section>

      <p className="secondary-text tp-hint">
        Seret untuk memutar (orbit) · gulir/cubit untuk zoom. Cone biru = pancaran HC-SR04 dari tutup toren;
        jarak ultrasonik (cm) diukur dari sensor ke permukaan air — zona buta &lt; 2 cm, maksimum 400 cm.
      </p>

      <HudCards
        distanceCm={distanceCm}
        measuredCm={measuredCm}
        sensorView={sensorView}
        levelPercent={levelPercent}
        sensorEmptyCm={sensorEmptyCm}
        sensorFullCm={sensorFullCm}
        valid={valid}
        stale={stale}
        quality={quality}
        volumeLiter={volumeLiter}
        remainingLiter={remainingLiter}
        tankCapacityLiters={tankCapacityLiters}
        diameterCm={diameterCm}
      />

      {/* hint orbit dipindah ke atas kartu HUD agar terlihat tanpa scroll */}
    </main>
  );
}
