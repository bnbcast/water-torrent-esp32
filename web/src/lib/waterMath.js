// Pure math, automatic water volume/remaining/fill-session breakdown, and
// ultrasonic target classification descriptions for the web dashboard.
// Zero DOM/React dependencies — safe to import from Node unit tests and UI.

// Reference presets, from a small glass up to a 4.000+ L house tank.
// Straight tank dimensions (capacity, diameter, height) come from the
// Penguin Indonesia "Catalog Residential Digital" (General Tank TB series,
// pp. 12-13), https://penguin.id/wp-content/uploads/2026/12/Catalog-Residential-Digital-121426.pdf
// Calibration values assume the HC-SR04 sits on the top lid facing straight
// down: emptyCm ≈ catalog height − 4 cm (lid/lip allowance), fullCm = safe
// air gap at the full mark. Every preset can still be corrected manually
// with a tape measure (cal empty <cm> / cal full <cm>) from the dashboard.
export const CONTAINER_PRESETS = [
  {
    id: 'gelas',
    label: 'Gelas',
    emptyCm: 10.8,
    fullCm: 2.3,
    liters: 0.35,
    note: 'Gelas uji tinggi air 8,5 cm · offset sensor 2,3 cm',
  },
  {
    id: 'ember',
    label: 'Ember 20 L',
    emptyCm: 34,
    fullCm: 6,
    liters: 20,
    note: 'Ember rumah tangga ~20 L · tinggi air 28 cm',
  },
  {
    id: 'toren-300',
    label: '300 L',
    emptyCm: 93,
    fullCm: 12,
    liters: 300,
    diameterCm: 69,
    heightCm: 97,
    note: 'Penguin TB 32 · Ø69 × 97 cm · sensor di tutup atas',
  },
  {
    id: 'toren-520',
    label: '520 L',
    emptyCm: 114,
    fullCm: 18,
    liters: 520,
    diameterCm: 83,
    heightCm: 118,
    note: 'Penguin TB 55 · Ø83 × 118 cm · sensor di tutup atas',
  },
  {
    id: 'toren-1050',
    label: '1.050 L',
    emptyCm: 138,
    fullCm: 17,
    liters: 1050,
    diameterCm: 105,
    heightCm: 142,
    note: 'Penguin TB 110 · Ø105 × 142 cm · sensor di tutup atas',
  },
  {
    id: 'toren-1550',
    label: '1.550 L',
    emptyCm: 164,
    fullCm: 17,
    liters: 1550,
    diameterCm: 116,
    heightCm: 168,
    note: 'Penguin TB 160 · Ø116 × 168 cm · sensor di tutup atas',
  },
  {
    id: 'toren-2000',
    label: '2.000 L',
    emptyCm: 152,
    fullCm: 15,
    liters: 2000,
    diameterCm: 144,
    heightCm: 156,
    note: 'Penguin TB 200 · Ø144 × 156 cm · sensor di tutup atas',
  },
  {
    id: 'toren-3100',
    label: '3.100 L',
    emptyCm: 224,
    fullCm: 18,
    liters: 3100,
    diameterCm: 144,
    heightCm: 228,
    note: 'Penguin TB 300 · Ø144 × 228 cm · sensor di tutup atas',
  },
  {
    id: 'toren-4100',
    label: '4.100 L',
    emptyCm: 223,
    fullCm: 18,
    liters: 4100,
    diameterCm: 165,
    heightCm: 227,
    note: 'Penguin TB 400 · Ø165 × 227 cm (≈4.000 L) · sensor di tutup atas',
  },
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
