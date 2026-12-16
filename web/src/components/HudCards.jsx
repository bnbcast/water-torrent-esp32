import {
  zoneForDistance,
  coneDiameterRatio,
  coneRadiusCm,
  WALL_ECHO_RATIO,
  formatCm,
  levelFractionFromDistance,
  waterDistanceCm,
} from './tank3dMath.js';
import { formatLiterId } from '../lib/formatId.js';

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function formatPercent(v) {
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(1).replace('.', ',')}%`;
}

function formatLiter(v) {
  // ml-aware + id-ID grouping, matching App formatVolume semantics.
  return formatLiterId(v);
}

export default function HudCards({
  distanceCm = null,
  levelPercent = null,
  sensorEmptyCm = 120,
  sensorFullCm = 20,
  valid = true,
  stale = false,
  quality = null,
  volumeLiter = null,
  tankCapacityLiters = null,
  diameterCm = null,
}) {
  const emptyCm = Number.isFinite(sensorEmptyCm) ? sensorEmptyCm : 120;
  const fullCm = Number.isFinite(sensorFullCm) ? sensorFullCm : 20;
  const span = emptyCm - fullCm;

  // Prefer the measured distance; fall back to deriving it from levelPercent.
  const distCm = waterDistanceCm({
    levelPercent,
    distanceCm,
    sensorEmptyCm: emptyCm,
    sensorFullCm: fullCm,
  });
  const hasDist = Number.isFinite(distCm);

  const zone = zoneForDistance(distCm);
  const zoneLabel =
    zone === 'blind'
      ? 'Zona buta'
      : zone === 'far'
        ? 'Di luar jangkauan'
        : zone === 'ok'
          ? 'Dalam jangkauan'
          : 'Tanpa data';

  // Water height = empty distance − current distance. Deliberately NOT
  // clamped to the calibration span: a surface above the full point reports
  // its real height (flagged below) instead of freezing at span cm.
  const waterHeightCm = hasDist ? Math.max(emptyCm - distCm, 0) : null;
  const aboveFull = hasDist && distCm < fullCm;
  const belowEmpty = hasDist && distCm > emptyCm;
  const outOfCalibration = aboveFull || belowEmpty;

  // Level %: prefer the explicit reading, otherwise derive it from distance.
  const levelFraction = levelFractionFromDistance(distCm, emptyCm, fullCm);
  const levelPct = Number.isFinite(levelPercent)
    ? clampNum(levelPercent, 0, 100)
    : levelFraction != null
      ? levelFraction * 100
      : null;

  const volumeShown = Number.isFinite(volumeLiter)
    ? volumeLiter
    : levelPct != null && Number.isFinite(tankCapacityLiters) && tankCapacityLiters > 0
      ? (levelPct / 100) * tankCapacityLiters
      : null;

  const coneRadius = coneRadiusCm(distCm);
  const coneDiameterCm = coneRadius != null ? 2 * coneRadius : null;
  const hasDiameter = Number.isFinite(diameterCm) && diameterCm > 0;
  const coneRatio = coneDiameterRatio(distCm, diameterCm);
  const wallEchoRisk =
    zone === 'ok' && hasDiameter && coneRatio != null && coneRatio > WALL_ECHO_RATIO;

  const qualityText = typeof quality === 'string' && quality ? quality : '—';

  return (
    <div className="tp-cards">
      <div className="tp-card">
        <span className="tp-card-label">Jarak sensor</span>
        <span className="tp-card-value">{formatCm(distCm)}</span>
        <span className="tp-card-note">{zoneLabel}</span>
      </div>

      <div className="tp-card">
        <span className="tp-card-label">Tinggi air</span>
        <span className="tp-card-value">
          {waterHeightCm != null ? formatCm(waterHeightCm) : '—'}
        </span>
        {outOfCalibration && (
          <span className="tp-card-note tp-warn">
            {aboveFull ? 'Di atas titik penuh' : 'Di bawah titik kosong'}
          </span>
        )}
      </div>

      <div className="tp-card">
        <span className="tp-card-label">Volume air</span>
        <span className="tp-card-value">
          {volumeShown != null ? formatLiter(volumeShown) : '—'}
        </span>
        {levelPct != null && (
          <span className="tp-card-note">{formatPercent(levelPct)}</span>
        )}
      </div>

      <div className="tp-card">
        <span className="tp-card-label">Jejak cone (Ø)</span>
        <span className="tp-card-value">
          {coneDiameterCm != null ? formatCm(coneDiameterCm) : '—'}
        </span>
        {coneDiameterCm != null && hasDiameter && coneRatio != null && (
          <span className="tp-card-note">
            {formatPercent(coneRatio * 100)} dari diameter {formatCm(diameterCm)}
          </span>
        )}
        {wallEchoRisk && (
          <span className="tp-card-note tp-warn">
            Perhatian: jejak cone menyentuh dinding, rawan pantulan palsu
          </span>
        )}
      </div>

      <div className="tp-card">
        <span className="tp-card-label">Kualitas &amp; status</span>
        <span className="tp-card-value">{qualityText}</span>
        {stale && <span className="tp-card-note tp-warn">Data basi</span>}
        {valid === false && (
          <span className="tp-card-note tp-warn">Sinyal tidak valid</span>
        )}
      </div>
    </div>
  );
}
