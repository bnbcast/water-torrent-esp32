// Pure math, automatic water volume/remaining/fill-session breakdown, and
// ultrasonic target classification descriptions for the web dashboard.
// Zero DOM/React dependencies — safe to import from Node unit tests and UI.

// Official Penguin Indonesia "General Tank" TB series catalog/datasheet
// (Residential Digital Catalog 2026, pp. 12-13). Dimensions are external
// diameter × height in cm; capacities in liters as printed by Penguin.
export const TB_TANK_DATASHEET = {
  title: 'Katalog Penguin Indonesia — Residential Digital 2026, TB Tank hlm. 12–13',
  url: 'https://penguin.id/wp-content/uploads/2026/12/Catalog-Residential-Digital-121426.pdf',
};

// Sensor face sits ~4 cm below the lid top when mounted on the top lid.
const SENSOR_LID_OFFSET_CM = 4;

const round1 = (v) => Math.round(v * 10) / 10;
const idNum = (v, digits = 1) => {
  const [int, dec] = Number(v).toFixed(digits).split('.');
  const intFmt = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const decTrim = dec ? dec.replace(/0+$/, '') : '';
  return decTrim ? `${intFmt},${decTrim}` : intFmt;
};

// Accurate datasheet preset: the 100% level is the height of a straight
// cylinder holding exactly the catalog liters (V ÷ πr²) above the flat base.
// fullCm is the remaining sensor→water gap; emptyCm = height − lid offset.
const tbPreset = (model, liters, diameterCm, heightCm) => {
  const emptyCm = round1(heightCm - SENSOR_LID_OFFSET_CM);
  const waterHeightCm = round1((liters * 1000) / (Math.PI * (diameterCm / 2) ** 2));
  const fullCm = round1(emptyCm - waterHeightCm);
  const coneCm = 2 * emptyCm * Math.tan((15 * Math.PI) / 180);
  const narrow = coneCm >= diameterCm;
  const note = `Ø${idNum(diameterCm)} × ${idNum(heightCm)} cm · air 100% = ${idNum(waterHeightCm)} cm dari dasar${narrow ? ' · Ø sempit: pasang sensor tepat di tengah' : ''}`;
  return {
    id: `toren-${liters}`,
    label: `${idNum(liters, 0)} L`,
    model,
    emptyCm,
    fullCm,
    liters,
    diameterCm,
    heightCm,
    sourceLabel: 'Katalog Penguin TB Tank 2026 hlm. 12–13',
    sourceUrl: TB_TANK_DATASHEET.url,
    note,
    ...(narrow ? { coneRisk: true } : {}),
  };
};

// Reference presets from a small test glass up to a 15.000 L house tank.
// TB 2000/TB 3000 (19.800/30.000 L) are omitted: their heights (412/434 cm)
// exceed the HC-SR04 400 cm range. Every preset can still be corrected
// manually with the tape-measure inputs (cal empty/full <cm>).
export const CONTAINER_PRESETS = [
  {
    id: 'gelas',
    label: 'Gelas',
    emptyCm: 10.8,
    fullCm: 2.3,
    liters: 0.35,
    diameterCm: 7.2,
    note: 'Gelas uji Ø7,2 × 8,5 cm air · offset sensor 2,3 cm (ukur manual)',
  },
  {
    id: 'ember',
    label: 'Ember 20 L',
    emptyCm: 34,
    fullCm: 6,
    liters: 20,
    diameterCm: 30.2,
    note: 'Ember rumah tangga ~20 L · Ø30,2 × 28 cm air (ukur manual)',
  },
  tbPreset('TB 32', 300, 69, 97),
  tbPreset('TB 55', 520, 83, 118),
  tbPreset('TB 70', 650, 88, 135.5),
  tbPreset('TB 80', 800, 83, 177),
  tbPreset('TB 110', 1050, 105, 142),
  tbPreset('TB 120', 1200, 105, 163),
  tbPreset('TB 160', 1550, 116, 168),
  tbPreset('TB 200', 2000, 144, 156.4),
  tbPreset('TB 220', 2250, 144, 175),
  tbPreset('TB 300', 3100, 144, 228),
  tbPreset('TB 400', 4100, 165, 227),
  tbPreset('TB 500', 5100, 185, 235),
  tbPreset('TB 800', 8000, 216, 264),
  tbPreset('TB 1000', 11000, 216, 351.5),
  tbPreset('TB 1500', 15000, 269, 317),
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Automatic cylindrical capacity estimate (liters) from emptyCm & fullCm when
 * the user has not entered an explicit liter capacity yet.
 * Mirrors firmware estimateAutoCapacityLiters(): D ≈ 0.84 * emptyCm.
 */
export function estimateAutoCapacityLiters(emptyCm, fullCm) {
  if (!isNum(emptyCm) || !isNum(fullCm)) return 0;
  const spanCm = emptyCm - fullCm;
  if (emptyCm <= 0 || spanCm <= 1) return 0;
  const radiusCm = 0.42 * emptyCm;
  return (Math.PI * radiusCm * radiusCm * spanCm) / 1000;
}

/**
 * Format seconds into concise Indonesian duration, e.g. 45 -> "45 dtk",
 * 185 -> "3 mnt", 3900 -> "1 jam 5 mnt".
 */
export function formatDurationId(sec) {
  if (!isNum(sec) || sec < 0) return '—';
  const s = Math.round(sec);
  if (s < 60) return `${s} dtk`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const remS = s % 60;
  if (h > 0) return m > 0 ? `${h} jam ${m} mnt` : `${h} jam`;
  if (m < 5 && remS > 0) return `${m} mnt ${remS} dtk`;
  return `${m} mnt`;
}

/**
 * 10-cell x 5-substep progress bar levels (0..5 per cell), matching 16x2 I2C LCD
 * custom-character bar logic (bar0..bar5).
 */
export function computeSubBarLevels(percent, totalBars = 10) {
  const pct = isNum(percent) ? clamp(percent, 0, 100) : 0;
  const count = Number.isInteger(totalBars) && totalBars > 0 ? totalBars : 10;
  const filledSub = Math.round((pct / 100) * count * 5);
  const bars = [];
  for (let i = 0; i < count; i++) {
    bars.push(clamp(filledSub - i * 5, 0, 5));
  }
  return bars;
}

/**
 * Classify what the ultrasonic sensor is currently looking at and return
 * human-readable Indonesian UI labels, tones, and helper flags.
 */
export function describeSensorTarget(reading) {
  if (!reading) {
    return {
      kind: 'menunggu',
      badge: 'Menunggu sensor',
      title: 'Menunggu bacaan sensor',
      description: 'Hubungkan ESP32 lewat MQTT atau USB untuk mulai mendeteksi target.',
      tone: 'neutral',
      countingWater: false,
      measuredCm: null,
      canForceWaterLock: false,
    };
  }

  const rawView = reading.sensorView || (reading.valid === false ? 'langit' : 'air');
  const kind =
    rawView === 'di-luar'
      ? 'tembok'
      : rawView === 'no-echo'
        ? 'langit'
        : rawView;

  const measuredCm = isNum(reading.measuredCm)
    ? reading.measuredCm
    : isNum(reading.distanceCm)
      ? reading.distanceCm
      : isNum(reading.probeCm)
        ? reading.probeCm
        : null;
  const cmText = measuredCm != null ? `${measuredCm.toFixed(1).replace('.', ',')} cm` : null;
  const emptyCm = isNum(reading.sensorEmptyCm) ? reading.sensorEmptyCm : 120;
  const fullCm = isNum(reading.sensorFullCm) ? reading.sensorFullCm : 20;
  const insideSpan = measuredCm != null && measuredCm >= fullCm - 2 && measuredCm <= emptyCm + 4;

  switch (kind) {
    case 'air': {
      const flowing = reading.flowState === 'mengisi' || reading.flowState === 'berkurang';
      const wavy = isNum(reading.spreadCm) && reading.spreadCm > 0.6;
      return {
        kind: 'air',
        badge: flowing ? 'Mengukur: Air (Aktif)' : 'Mengukur: Air',
        title: 'Permukaan Air',
        description:
          flowing || wavy
            ? `Pantulan permukaan air aktif${cmText ? ` pada jarak ${cmText}` : ''} — menghitung isi & perubahan air otomatis.`
            : `Pantulan permukaan air tenang${cmText ? ` pada jarak ${cmText}` : ''} — perhitungan air aktif.`,
        tone: 'blue',
        countingWater: true,
        measuredCm,
        canForceWaterLock: false,
      };
    }
    case 'dasar-toren':
      return {
        kind: 'dasar-toren',
        badge: 'Mengukur: Dasar Wadah (Kosong)',
        title: 'Dasar Toren / Wadah Kosong',
        description: `Pantulan menyentuh dasar wadah${cmText ? ` (${cmText})` : ''} — air terisi 0%.`,
        tone: 'orange',
        countingWater: true,
        measuredCm,
        canForceWaterLock: false,
      };
    case 'di-atas-penuh':
      return {
        kind: 'di-atas-penuh',
        badge: 'Mengukur: Air Melampaui Penuh',
        title: 'Air di Atas Garis Penuh',
        description: `Permukaan${cmText ? ` (${cmText})` : ''} melewati batas penuh ${fullCm} cm.`,
        tone: 'orange',
        countingWater: true,
        measuredCm,
        canForceWaterLock: false,
      };
    case 'tembok':
      return {
        kind: 'tembok',
        badge: `Mengukur: Tembok / Benda Padat${cmText ? ` (${cmText})` : ''}`,
        title: 'Tembok / Bidang Padat Diam',
        description:
          measuredCm != null && measuredCm > emptyCm
            ? `Target padat pada ${cmText} melebihi dasar wadah (${emptyCm} cm) — bukan air, level air dikunci.`
            : `Target padat diam${cmText ? ` pada ${cmText}` : ''} (lompatan non-air) — tidak dihitung sebagai air.`,
        tone: 'purple',
        countingWater: false,
        measuredCm,
        canForceWaterLock: insideSpan,
      };
    case 'langit':
      return {
        kind: 'langit',
        badge: 'Mengukur: Langit / Ruang Terbuka',
        title: 'Langit / Ruang Terbuka (> 4 m)',
        description: 'Sensor sehat tetapi tidak ada pantulan kembali dalam 400 cm — menghadap langit atau ruang kosong.',
        tone: 'neutral',
        countingWater: false,
        measuredCm: null,
        canForceWaterLock: false,
      };
    case 'objek-dekat':
      return {
        kind: 'objek-dekat',
        badge: `Mengukur: Halangan Dekat${cmText ? ` (${cmText})` : ''}`,
        title: 'Halangan / Objek Terlalu Dekat',
        description: `Ada tangan, tutup, atau benda terlalu dekat di depan sensor${cmText ? ` (${cmText})` : ' (< 2 cm)'}.`,
        tone: 'orange',
        countingWater: false,
        measuredCm,
        canForceWaterLock: false,
      };
    case 'objek-lain':
      return {
        kind: 'objek-lain',
        badge: `Mengukur: Objek Lain / Bergerak${cmText ? ` (${cmText})` : ''}`,
        title: 'Objek Bergerak / Pantulan Ganda',
        description: `Jarak melompat mendadak${cmText ? ` ke ${cmText}` : ''} — gerakan tangan, sensor digeser, atau pantulan dinding.`,
        tone: 'orange',
        countingWater: false,
        measuredCm,
        canForceWaterLock: insideSpan,
      };
    case 'kabel-error':
      return {
        kind: 'kabel-error',
        badge: 'Sensor Tidak Merespons',
        title: 'Kabel / Tegangan Sensor Bermasalah',
        description: 'Pin ECHO tidak berdenyut setelah trigger — periksa kabel VCC 5V, GND, TRIG (GPIO13), dan ECHO (GPIO14).',
        tone: 'red',
        countingWater: false,
        measuredCm: null,
        canForceWaterLock: false,
      };
    default:
      return {
        kind: 'menunggu',
        badge: 'Menstabilkan…',
        title: 'Menstabilkan Bacaan Awal',
        description: 'Sensor sedang mengumpulkan ping awal…',
        tone: 'neutral',
        countingWater: false,
        measuredCm,
        canForceWaterLock: false,
      };
  }
}

/**
 * Full automatic water breakdown:
 * - filled ("air keisi berapa"): liters, cm, %
 * - unfilled ("belum keisi berapa"): liters, cm, %
 * - capacity & source ("lokal", "manual", "tabel", "otomatis")
 * - flow & fill/drain session ("pas lagi ngisi berapa naik berapa", rate, ETA)
 */
export function computeWaterBreakdown(reading, localCapacityLiters = 0) {
  const emptyCm = isNum(reading?.sensorEmptyCm) ? reading.sensorEmptyCm : 120;
  const fullCm = isNum(reading?.sensorFullCm) ? reading.sensorFullCm : 20;
  const spanCm = Math.max(0, emptyCm - fullCm);

  const localCap = isNum(localCapacityLiters) && localCapacityLiters > 0 ? localCapacityLiters : 0;
  const fwEffCap =
    isNum(reading?.effectiveCapacityLiters) && reading.effectiveCapacityLiters > 0
      ? reading.effectiveCapacityLiters
      : isNum(reading?.tankCapacityLiters) && reading.tankCapacityLiters > 0
        ? reading.tankCapacityLiters
        : 0;
  const autoCap = estimateAutoCapacityLiters(emptyCm, fullCm);

  const capacityLiters = localCap || fwEffCap || autoCap;
  const capacitySource = localCap
    ? 'lokal'
    : reading?.capacitySource ||
      (isNum(reading?.tankCapacityLiters) && reading.tankCapacityLiters > 0 ? 'manual' : 'otomatis');

  const target = describeSensorTarget(reading);
  const distCm = isNum(reading?.distanceCm) ? reading.distanceCm : null;

  const filledPercent =
    target.countingWater && isNum(reading?.levelPercent)
      ? clamp(reading.levelPercent, 0, 100)
      : target.countingWater && distCm != null && spanCm > 0
        ? clamp(((emptyCm - distCm) / spanCm) * 100, 0, 100)
        : null;

  const unfilledPercent = filledPercent != null ? clamp(100 - filledPercent, 0, 100) : null;

  const filledCm =
    target.countingWater && isNum(reading?.waterHeightCm)
      ? Math.max(0, reading.waterHeightCm)
      : target.countingWater && distCm != null
        ? Math.max(0, emptyCm - distCm)
        : null;

  const unfilledCm =
    target.countingWater && isNum(reading?.remainingCm)
      ? Math.max(0, reading.remainingCm)
      : target.countingWater && distCm != null
        ? Math.max(0, distCm - fullCm)
        : filledCm != null && spanCm > 0
          ? Math.max(0, spanCm - filledCm)
          : null;

  // Prefer firmware table/volume when no local override; rescale if user set localCapacity.
  const capScale = localCap > 0 && fwEffCap > 0 ? localCap / fwEffCap : 1;
  let filledLiters = null;
  if (target.countingWater) {
    if (localCap > 0 && filledPercent != null) {
      filledLiters = (filledPercent / 100) * localCap;
    } else if (isNum(reading?.volumeLiter)) {
      filledLiters = reading.volumeLiter;
    } else if (capacityLiters > 0 && filledPercent != null) {
      filledLiters = (filledPercent / 100) * capacityLiters;
    }
  }

  const unfilledLiters =
    filledLiters != null && capacityLiters > 0
      ? Math.max(0, capacityLiters - filledLiters)
      : target.countingWater && isNum(reading?.remainingLiter) && localCap === 0
        ? Math.max(0, reading.remainingLiter)
        : null;

  const lastWaterPercent = isNum(reading?.lastWaterPercent) ? clamp(reading.lastWaterPercent, 0, 100) : null;
  const lastWaterLiters =
    localCap > 0 && lastWaterPercent != null
      ? (lastWaterPercent / 100) * localCap
      : isNum(reading?.lastWaterLiter)
        ? reading.lastWaterLiter
        : capacityLiters > 0 && lastWaterPercent != null
          ? (lastWaterPercent / 100) * capacityLiters
          : null;

  const flowState = target.countingWater && typeof reading?.flowState === 'string' ? reading.flowState : 'stabil';
  const rateCmMin = target.countingWater && isNum(reading?.flowRateCmMin) ? reading.flowRateCmMin : 0;
  const rateLMin =
    target.countingWater && isNum(reading?.flowRateLMin)
      ? reading.flowRateLMin * capScale
      : spanCm > 0 && capacityLiters > 0
        ? (rateCmMin / spanCm) * capacityLiters
        : 0;

  const deltaCm = isNum(reading?.sessionDeltaCm) ? reading.sessionDeltaCm : 0;
  const deltaPct = isNum(reading?.sessionDeltaPct) ? reading.sessionDeltaPct : 0;
  const deltaLiters =
    localCap > 0
      ? (deltaPct / 100) * localCap
      : isNum(reading?.sessionDeltaLiter)
        ? reading.sessionDeltaLiter
        : spanCm > 0 && capacityLiters > 0
          ? (deltaCm / spanCm) * capacityLiters
          : 0;

  let etaSec = target.countingWater && isNum(reading?.etaSec) ? reading.etaSec : null;
  if (etaSec == null && flowState === 'mengisi' && rateCmMin > 0.12 && unfilledCm != null && unfilledCm > 0.05) {
    etaSec = Math.round((unfilledCm / rateCmMin) * 60);
  } else if (etaSec == null && flowState === 'berkurang' && rateCmMin < -0.12 && filledCm != null && filledCm > 0.05) {
    etaSec = Math.round((filledCm / -rateCmMin) * 60);
  }

  return {
    emptyCm,
    fullCm,
    spanCm,
    capacityLiters,
    capacitySource,
    target,
    filledPercent,
    unfilledPercent,
    filledCm,
    unfilledCm,
    filledLiters,
    unfilledLiters,
    lastWaterPercent,
    lastWaterLiters,
    flow: {
      state: flowState,
      rateCmMin,
      rateLMin,
      sessionActive: reading?.sessionActive === true && target.countingWater,
      sessionType: typeof reading?.sessionType === 'string' ? reading.sessionType : 'stabil',
      deltaCm,
      deltaLiters,
      deltaPct,
      startPct: isNum(reading?.sessionStartPct) ? reading.sessionStartPct : null,
      durationSec: isNum(reading?.sessionDurationSec) ? reading.sessionDurationSec : 0,
      etaSec,
    },
  };
}

/**
 * Estimate HC-SR04 measurement error rate for the active tank/container size,
 * broken down into sensor resolution, temperature drift, live ripple/spread,
 * beam-cone wall risk, blind-zone proximity, and practical mitigations.
 */
export function computeSizeErrorProfile({
  emptyCm = 120,
  fullCm = 20,
  capacityLiters = 0,
  diameterCm = null,
  refTempC = 28,
  liveTempC = null,
  spreadCm = null,
  qualityScore = null,
  failRatePct = null,
  rssi = null,
  presetLabel = null,
  presetModel = null,
} = {}) {
  const safeEmpty = isNum(emptyCm) && emptyCm > 0 ? emptyCm : 120;
  const safeFull = isNum(fullCm) && fullCm >= 0 ? fullCm : 20;
  const spanCm = Math.max(1, safeEmpty - safeFull);
  const capL = isNum(capacityLiters) && capacityLiters > 0 ? capacityLiters : 0;
  const tempVal = isNum(liveTempC) ? liveTempC : isNum(refTempC) ? refTempC : 28;
  const speedMs = 331.3 + 0.606 * tempVal;

  // 1) Hardware nominal accuracy (±0.3 cm for HC-SR04)
  const sensorErrCm = 0.3;
  const sensorErrPct = (sensorErrCm / spanCm) * 100;

  // 2) Speed-of-sound temperature drift (assume ±5 °C swing without live temp sensor)
  const hasLiveTemp = isNum(liveTempC);
  const assumedDeltaC = hasLiveTemp ? 0.5 : 5;
  const tempErrCm = Math.max(0.05, safeEmpty * ((0.606 * assumedDeltaC) / speedMs));
  const tempErrPct = (tempErrCm / spanCm) * 100;

  // 3) Live surface ripple / spread from firmware telemetry
  const liveSpreadCm = isNum(spreadCm) && spreadCm > 0 ? spreadCm : 0;
  const liveSpreadPct = (liveSpreadCm / spanCm) * 100;

  // Combined RSS estimate
  const totalErrCm = Math.hypot(sensorErrCm, tempErrCm, liveSpreadCm);
  const totalErrPct = (totalErrCm / spanCm) * 100;
  const totalErrLiters = capL > 0 ? (totalErrPct / 100) * capL : 0;

  // Beam geometry (HC-SR04 15° half-angle -> 30° full cone)
  const coneCm = 2 * safeEmpty * Math.tan((15 * Math.PI) / 180);
  const coneRatio = isNum(diameterCm) && diameterCm > 0 ? coneCm / diameterCm : null;

  const blindZoneRisk = safeFull < 3 ? 'tinggi' : safeFull < 20 ? 'sedang' : 'aman';
  const rangeRisk = safeEmpty > 380 ? 'tinggi' : safeEmpty >= 320 ? 'sedang' : 'aman';

  const sizeLabel = presetModel
    ? `${presetModel}${presetLabel ? ` · ${presetLabel}` : ''}`
    : presetLabel || `Kustom (${Math.round(spanCm)} cm)`;

  const fmtPct = (v) => `±${v.toFixed(v < 1 ? 2 : 1).replace('.', ',')}%`;
  const fmtCm = (v) => `±${v.toFixed(v < 1 ? 2 : 1).replace('.', ',')} cm`;

  const factors = [];

  if (coneRatio != null && coneRatio >= 0.78) {
    const high = coneRatio >= 1;
    factors.push({
      id: 'cone',
      severity: high ? 'tinggi' : 'sedang',
      title: 'Pantulan Dinding (Kerucut 30°)',
      impact: `Ø kerucut ${Math.round(coneCm)} cm vs Ø tangki ${Math.round(diameterCm)} cm`,
      cause: high
        ? 'Saat air hampir kosong, lebar pancaran ultrasonik melebihi diameter tangki sehingga mengenai dinding.'
        : 'Lebar pancaran mendekati dinding tangki; posisi sensor sedikit miring langsung memicu gema palsu.',
      fix: 'Pasang sensor tepat di titik tengah tutup, tegak lurus 90° terhadap air, dan jauhkan dari lekukan dinding atau pipa.',
    });
  }

  if (blindZoneRisk === 'tinggi') {
    factors.push({
      id: 'blind-high',
      severity: 'tinggi',
      title: 'Mendekati Area Buta (< 3 cm)',
      impact: `Jarak penuh ${safeFull.toFixed(1).replace('.', ',')} cm`,
      cause: 'HC-SR04 memiliki zona buta ~2 cm di depan transduser sehingga gema saat wadah penuh mudah terpotong atau melompat.',
      fix: 'Naikkan dudukan sensor agar jarak penuh minimal 5 cm (atau 25 cm jika memakai sensor waterproof JSN-SR04T).',
    });
  } else if (blindZoneRisk === 'sedang') {
    factors.push({
      id: 'blind-mid',
      severity: 'info',
      title: 'Catatan Zona Buta Sensor Waterproof',
      impact: `Jarak penuh ${safeFull.toFixed(1).replace('.', ',')} cm`,
      cause: 'Aman untuk HC-SR04 biasa, tetapi terlalu dekat bila suatu saat diganti ke JSN-SR04T (area buta 20–25 cm).',
      fix: 'Jika ganti ke JSN-SR04T, tambahkan leher/spacer pipa agar jarak air saat penuh minimal 25 cm.',
    });
  }

  if (rangeRisk !== 'aman') {
    factors.push({
      id: 'range',
      severity: rangeRisk,
      title: 'Mendekati Batas Jarak 400 cm',
      impact: `Jarak kosong ${safeEmpty.toFixed(0)} cm`,
      cause: 'Gema ultrasonik melemah drastis di atas 3,2 m dan rawan timeout/no-echo saat permukaan air beriak.',
      fix: 'Pastikan suplai 5V stabil dan sensor tegak lurus; untuk toren > 3,5 m pertimbangkan sensor tekanan hidrostatis.',
    });
  }

  if (liveSpreadCm > 0.5) {
    factors.push({
      id: 'ripple',
      severity: liveSpreadCm > 1.2 ? 'tinggi' : 'sedang',
      title: 'Riak & Cipratan Air Terdeteksi',
      impact: `Fluktuasi langsung ${fmtCm(liveSpreadCm)} (${fmtPct(liveSpreadPct)})`,
      cause: 'Aliran air masuk, angin, atau cipratan tepat di bawah sensor membuat pantulan berubah-ubah.',
      fix: 'Geser posisi sensor menjauh dari lubang inlet atau masukkan jalur ukur ke pipa PVC berlubang (stilling pipe).',
    });
  }

  if (spanCm < 25) {
    factors.push({
      id: 'short-span',
      severity: spanCm < 12 ? 'tinggi' : 'sedang',
      title: 'Rentang Ukur Pendek',
      impact: `Tinggi air aktif ${spanCm.toFixed(1).replace('.', ',')} cm (${fmtPct(sensorErrPct)} dasar)`,
      cause: 'Noise tetap HC-SR04 (±0,3 cm) menjadi jauh lebih besar persentasenya saat dibagi tinggi wadah yang dangkal.',
      fix: 'Wajar untuk gelas/ember uji; pada toren asli (span > 90 cm) persen error otomatis turun di bawah ±0,4%.',
    });
  }

  if (isNum(failRatePct) && failRatePct >= 15) {
    factors.push({
      id: 'sample-fail',
      severity: failRatePct >= 40 ? 'tinggi' : 'sedang',
      title: 'Rasio Sampel Sensor Gagal Tinggi',
      impact: `${Math.round(failRatePct)}% sampel gagal pantul`,
      cause: 'Banyak ping HC-SR04 tidak kembali atau ditolak filter (embun, cipratan, dinding miring, atau kabel longgar).',
      fix: 'Cek permukaan transduser dari embun/kotoran, pastikan tegak lurus 90°, dan periksa sambungan TRIG/ECHO/5V.',
    });
  }

  if (isNum(rssi) && rssi <= -78) {
    factors.push({
      id: 'wifi-weak',
      severity: rssi <= -85 ? 'tinggi' : 'sedang',
      title: 'Sinyal WiFi Lemah',
      impact: `RSSI ${Math.round(rssi)} dBm`,
      cause: 'Jarak router ke toren terlalu jauh atau terhalang dak beton sehingga laporan MQTT rawan putus.',
      fix: 'Dekatkan router/repeater ke area toren, atau arahkan antena modul ESP32 lebih bebas dari logam.',
    });
  }

  if (!hasLiveTemp) {
    factors.push({
      id: 'temp',
      severity: tempErrPct > 1.5 ? 'sedang' : 'info',
      title: 'Perubahan Suhu Udara Ruang Tangki',
      impact: `Estimasi ${fmtCm(tempErrCm)} (${fmtPct(tempErrPct)}) untuk ±5 °C`,
      cause: `Kecepatan suara berubah ~0,17%/°C; tanpa sensor suhu aktif, sistem memakai acuan tetap ${Math.round(tempVal)} °C.`,
      fix: 'Sesuaikan suhu acuan di bagian Kalibrasi ke suhu rata-rata atap siang (±30–34 °C) atau tambahkan sensor DS18B20.',
    });
  }

  // Always show baseline HC-SR04 resolution + practical wiring tip when list is short.
  factors.push({
    id: 'resolution',
    severity: 'info',
    title: 'Resolusi Dasar HC-SR04',
    impact: `${fmtCm(sensorErrCm)} (${fmtPct(sensorErrPct)})`,
    cause: 'Batas ketelitian alami transduser 40 kHz dan timing pulseIn() pada ESP32.',
    fix: 'Gunakan kabel pendek & jauh dari relai pompa, serta median filter (sudah aktif di firmware).',
  });

  let risk = 'rendah';
  if (
    totalErrPct > 4 ||
    (coneRatio != null && coneRatio >= 1) ||
    blindZoneRisk === 'tinggi' ||
    rangeRisk === 'tinggi' ||
    (isNum(failRatePct) && failRatePct >= 40) ||
    (isNum(qualityScore) && qualityScore < 50)
  ) {
    risk = 'tinggi';
  } else if (
    totalErrPct > 1.5 ||
    (coneRatio != null && coneRatio >= 0.78) ||
    rangeRisk === 'sedang' ||
    liveSpreadCm > 0.6 ||
    (isNum(failRatePct) && failRatePct >= 15) ||
    (isNum(rssi) && rssi <= -82) ||
    (isNum(qualityScore) && qualityScore < 75)
  ) {
    risk = 'sedang';
  }

  return {
    sizeLabel,
    spanCm,
    sensorErrCm,
    sensorErrPct,
    tempErrCm,
    tempErrPct,
    hasLiveTemp,
    liveSpreadCm,
    liveSpreadPct,
    failRatePct: isNum(failRatePct) ? failRatePct : null,
    rssi: isNum(rssi) ? rssi : null,
    totalErrCm,
    totalErrPct,
    totalErrLiters,
    coneCm,
    coneRatio,
    blindZoneRisk,
    rangeRisk,
    risk,
    factors: factors.slice(0, 4),
  };
}
