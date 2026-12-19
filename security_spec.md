# Security Specification — Water Tank Monitor Firestore Rules

## 1. Data Invariants
1. **Strict Ownership**: Every document under `/users/{userId}/settings/{settingId}` and `/users/{userId}/history/{entryId}` belongs strictly to `userId` (`request.auth.uid == userId` and `ownerId == request.auth.uid`). No cross-user reads, lists, creates, updates, or deletes are allowed.
2. **Verified Identity**: All read and write access requires `request.auth != null` and `request.auth.token.email_verified == true`.
3. **Immutable Metadata**: `ownerId` and `createdAt` cannot be modified after creation. `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
4. **Strict Schema & Bounds**:
   - No shadow/ghost fields permitted on `create` (`hasAll` + `hasOnly`) or `update` (`affectedKeys().hasOnly(...)`).
   - All string fields enforce `size()` bounds; IDs match `^[a-zA-Z0-9_\-]+$` and `<= 128` chars.
   - Numeric telemetry/calibration values stay within realistic physical ranges (`refTempC`: 0–60, `customDiameterCm`: 4–400, `localCapacityLiters`: 0–100000, `startPct`/`endPct`/`levelPct`/`failRatePct`: 0–100, `rssi`: -120–0).
5. **No Unintended Collections / Default Deny**: Catch-all `match /{document=**} { allow read, write: if false; }` denies everything outside explicitly declared paths.
6. **No PII Stored**: Email, phone, and address are never persisted inside Firestore documents.

## 2. The "Dirty Dozen" Attack Payloads (All Must Fail with `PERMISSION_DENIED`)
1. Unauthenticated read of `/users/u1/history/fill-1`.
2. Unverified email user writing `/users/u1/settings/device`.
3. Cross-user read: `u2` attempting `get` on `/users/u1/settings/device`.
4. Cross-user list: `u2` attempting `list` on `/users/u1/history`.
5. Identity spoofing on create: `u1` creating `/users/u1/history/h1` with `ownerId: "u2"`.
6. Ghost field injection on create: `u1` creating settings with extra `isAdmin: true`.
7. Ghost field injection on update: `u1` updating history with extra `role: "owner"`.
8. Immutable field tampering: `u1` changing `ownerId` or `createdAt` on update.
9. Timestamp spoofing: `u1` creating entry with client-forged `createdAt` != `request.time`.
10. ID poisoning: `u1` creating `/users/u1/history/` with a 200-char or invalid-character ID.
11. Out-of-bounds value poisoning: `u1` setting `refTempC: 999` or `customDiameterCm: -10` or `type: "exec"`.
12. Setting ID abuse: `u1` writing `/users/u1/settings/arbitrary` instead of allowed `device` document (or invalid ID).
