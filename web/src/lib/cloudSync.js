import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../firebase.js';
import { MAX_HISTORY_ENTRIES, sanitizeEntry } from './historyLog.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clipStr = (v, maxLen) => (typeof v === 'string' ? v.slice(0, maxLen) : undefined);

function safeDocId(raw) {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128);
  return cleaned || `evt-${Date.now()}`;
}

export function sanitizeDeviceSettingsPayload({
  ownerId,
  customDiameterCm = null,
  refTempC = 28,
  localCapacityLiters = null,
  selectedPresetId = '',
}) {
  const payload = {
    ownerId: String(ownerId),
    refTempC: isNum(refTempC) ? clamp(refTempC, 0, 60) : 28,
    customDiameterCm: isNum(customDiameterCm) && customDiameterCm >= 4 && customDiameterCm <= 400
      ? Math.round(customDiameterCm * 10) / 10
      : null,
    localCapacityLiters: isNum(localCapacityLiters) && localCapacityLiters >= 0 && localCapacityLiters <= 100000
      ? Math.round(localCapacityLiters * 100) / 100
      : null,
    selectedPresetId: clipStr(selectedPresetId || '', 64) ?? '',
  };
  return payload;
}

export function sanitizeHistoryCloudPayload(uid, rawEntry) {
  const clean = sanitizeEntry(rawEntry);
  if (!clean) return null;

  const out = {
    ownerId: String(uid),
    type: clean.type,
    startMs: Math.max(0, Math.round(clean.startMs)),
    durationSec: clamp(isNum(clean.durationSec) ? clean.durationSec : 0, 0, 315360000),
    active: clean.active === true,
  };

  if (isNum(clean.endMs)) out.endMs = clamp(Math.round(clean.endMs), 0, 9999999999999);
  if (clean.reason != null) out.reason = clipStr(String(clean.reason), 200);
  if (clean.source != null) out.source = clipStr(String(clean.source), 40);
  if (clean.mode != null) out.mode = clipStr(String(clean.mode), 20);
  if (clean.alertKind != null) out.alertKind = clipStr(String(clean.alertKind), 40);
  if (clean.message != null) out.message = clipStr(String(clean.message), 200);
  if (isNum(clean.deltaLiters)) out.deltaLiters = clamp(clean.deltaLiters, -1000000, 1000000);
  if (isNum(clean.rateLMin)) out.rateLMin = clamp(clean.rateLMin, -100000, 100000);
  if (isNum(clean.startPct)) out.startPct = clamp(clean.startPct, 0, 100);
  if (isNum(clean.endPct)) out.endPct = clamp(clean.endPct, 0, 100);
  if (isNum(clean.levelPct)) out.levelPct = clamp(clean.levelPct, 0, 100);
  if (isNum(clean.bootCount)) out.bootCount = clamp(clean.bootCount, 0, 100000000);
  if (isNum(clean.prevUptimeMs)) out.prevUptimeMs = clamp(clean.prevUptimeMs, 0, 9999999999999);
  if (isNum(clean.endUptimeMs)) out.endUptimeMs = clamp(clean.endUptimeMs, 0, 9999999999999);
  if (isNum(clean.rssi)) out.rssi = clamp(clean.rssi, -120, 0);
  if (isNum(clean.failRatePct)) out.failRatePct = clamp(clean.failRatePct, 0, 100);

  return { id: safeDocId(clean.id), data: out };
}

export async function loadDeviceSettingsFromCloud(uid) {
  if (!uid || !db) return null;
  const path = `users/${uid}/settings/device`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'settings', 'device'));
    return snap.exists() ? snap.data() : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveDeviceSettingsToCloud(uid, settings) {
  if (!uid || !db) return;
  const path = `users/${uid}/settings/device`;
  const clean = sanitizeDeviceSettingsPayload({ ownerId: uid, ...settings });
  try {
    const ref = doc(db, 'users', uid, 'settings', 'device');
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await updateDoc(ref, {
        customDiameterCm: clean.customDiameterCm,
        refTempC: clean.refTempC,
        localCapacityLiters: clean.localCapacityLiters,
        selectedPresetId: clean.selectedPresetId,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ...clean,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadHistoryFromCloud(uid, maxCount = 200) {
  if (!uid || !db) return [];
  const path = `users/${uid}/history`;
  try {
    const q = query(
      collection(db, 'users', uid, 'history'),
      where('ownerId', '==', uid),
      orderBy('startMs', 'desc'),
      limit(Math.min(maxCount, MAX_HISTORY_ENTRIES)),
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => sanitizeEntry({ ...d.data(), id: d.id }))
      .filter(Boolean);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function upsertHistoryEntryToCloud(uid, entry) {
  if (!uid || !entry || !db) return;
  const prepared = sanitizeHistoryCloudPayload(uid, entry);
  if (!prepared) return;
  const path = `users/${uid}/history/${prepared.id}`;
  try {
    const ref = doc(db, 'users', uid, 'history', prepared.id);
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      const { ownerId: _o, type: _t, startMs: _s, ...patch } = prepared.data;
      await updateDoc(ref, { ...patch, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        ...prepared.data,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function clearHistoryInCloud(uid) {
  if (!uid || !db) return;
  const path = `users/${uid}/history`;
  try {
    const q = query(
      collection(db, 'users', uid, 'history'),
      where('ownerId', '==', uid),
      limit(200),
    );
    const snap = await getDocs(q);
    if (snap.empty) return;
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteSingleHistoryInCloud(uid, entryId) {
  if (!uid || !entryId || !db) return;
  const safeId = safeDocId(entryId);
  const path = `users/${uid}/history/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'history', safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function mergeHistoryLists(localEntries = [], cloudEntries = []) {
  const byId = new Map();
  for (const item of [...cloudEntries, ...localEntries]) {
    const clean = sanitizeEntry(item);
    if (!clean) continue;
    const prev = byId.get(clean.id);
    if (!prev) {
      byId.set(clean.id, clean);
    } else {
      // Prefer closed entry over stale active one, or longer duration / later endMs
      const preferNew =
        (prev.active && !clean.active) ||
        (prev.active === clean.active && (clean.endMs ?? 0) >= (prev.endMs ?? 0));
      if (preferNew) byId.set(clean.id, { ...prev, ...clean });
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.startMs - a.startMs)
    .slice(0, MAX_HISTORY_ENTRIES);
}
