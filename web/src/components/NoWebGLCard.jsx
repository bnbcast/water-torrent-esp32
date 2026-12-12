import { formatCm } from './tank3dMath.js';

/**
 * Fallback shown when WebGL2 is unavailable (App probe) or Tank3D fails to
 * load (ErrorBoundary content). Level/distance lines render only when the
 * corresponding prop is finite; `children` is an extra slot (e.g. volume).
 */
export default function NoWebGLCard({
  title = 'Visualisasi 3D tidak tersedia',
  levelPercent = null,
  distanceCm = null,
  children = null,
}) {
  const hasLevel = Number.isFinite(levelPercent);
  const hasDistance = Number.isFinite(distanceCm);

  return (
    <div className="tp-fallback" role="note">
      <h3>{title}</h3>
      <p>Browser atau perangkat ini tidak mendukung WebGL2. Data level, jarak, dan volume tetap tersedia di dashboard.</p>
      {children}
      {hasLevel && (
        <p>Level: {`${levelPercent.toFixed(1).replace('.', ',')} %`}</p>
      )}
      {hasDistance && <p>Jarak: {formatCm(distanceCm)}</p>}
    </div>
  );
}
