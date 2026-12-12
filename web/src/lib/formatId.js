const FALLBACK = '—';

function isFiniteNumber(v) {
  return Number.isFinite(v);
}

function normalizeDecimals(decimals) {
  if (!Number.isFinite(decimals)) return 1;
  return Math.min(100, Math.max(0, Math.trunc(decimals)));
}

function formatManualId(value, decimals) {
  const fixed = value.toFixed(decimals);
  if (!/^-?\d+(\.\d+)?$/.test(fixed)) {
    const en = value.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    const [intEn, fracEn] = en.split('.');
    const intId = intEn.replace(/,/g, '.');
    return fracEn !== undefined ? `${intId},${fracEn}` : intId;
  }
  const negative = fixed.startsWith('-');
  const [intPartRaw, fracPart] = (negative ? fixed.slice(1) : fixed).split('.');
  const intPart = intPartRaw.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const body = fracPart !== undefined ? `${intPart},${fracPart}` : intPart;
  return negative ? `-${body}` : body;
}

export function formatNumId(v, decimals = 1) {
  if (!isFiniteNumber(v)) return FALLBACK;
  const num = v === 0 ? 0 : v;
  const d = normalizeDecimals(decimals);
  try {
    const formatted = num.toLocaleString('id-ID', {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
    const isIdStyle =
      d > 0
        ? new RegExp(`,\\d{${d}}$`).test(formatted)
        : !formatted.includes(',');
    if (!isIdStyle) return formatManualId(num, d);
    return formatted;
  } catch {
    return formatManualId(num, d);
  }
}

export function formatCmId(v) {
  if (!isFiniteNumber(v)) return FALLBACK;
  return `${formatNumId(v, 1)} cm`;
}

export function formatPercentId(v) {
  if (!isFiniteNumber(v)) return FALLBACK;
  return `${formatNumId(v, 1)} %`;
}

export function formatUsId(v) {
  if (!isFiniteNumber(v)) return FALLBACK;
  return `${formatNumId(Math.round(v), 0)} µs`;
}

export function formatLiterId(v) {
  if (!isFiniteNumber(v)) return FALLBACK;
  return v < 1
    ? `${Math.round(v * 1000)} ml`
    : `${formatNumId(v, v < 10 ? 1 : 0)} L`;
}
