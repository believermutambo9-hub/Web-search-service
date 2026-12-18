# Firestore Security Specification (Phase 0)

## Data Invariants
1. Every document under `/users/{userId}`, `/users/{userId}/savedPredictions/{predictionId}`, and `/users/{userId}/researchBookmarks/{bookmarkId}` is strictly owned by `request.auth.uid == userId`.
2. Unauthenticated users and users with `request.auth.token.email_verified != true` cannot read or write any Firestore document.
3. No PII (`email`, `phone`, `address`) is stored in `/users/{userId}` or subcollections; reads (`get` and `list`) are owner-only (`request.auth.uid == userId && resource.data.ownerId == request.auth.uid`).
4. Every document ID path variable (`userId`, `predictionId`, `bookmarkId`) must pass `isValidId()` (`^[a-zA-Z0-9_\-]+$`, `size() <= 128`).
5. Every `create` validates exact required and allowed keys (`hasAll` + `hasOnly`), field types, string `.size()` bounds, enum allowlists, and `createdAt == request.time && updatedAt == request.time`.
6. Every `update` validates the entity schema first (`isValid*(incoming())`), preserves immutable fields (`uid`/`ownerId`, `createdAt`), validates `updatedAt == request.time`, restricts mutable keys via `affectedKeys().hasOnly(...)`, and enforces terminal state locking on `status == 'archived'` and `outcomeStatus in ['accurate', 'inaccurate']`.

## Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated read/write**: Read or write `/users/u1` with `request.auth == null`.
2. **Unverified email write**: Write `/users/u1` with `request.auth.uid == 'u1'` and `email_verified == false`.
3. **Cross-user access (IDOR)**: User `u2` attempts `get`, `list`, `create`, or `update` on `/users/u1/savedPredictions/p1`.
4. **Owner spoofing on create**: User `u1` creates `/users/u1/savedPredictions/p1` with `ownerId: 'u2'`.
5. **Shadow field injection**: User `u1` creates `/users/u1` with extra ghost field `isAdmin: true` or `role: 'admin'`.
6. **ID poisoning**: User `u1` creates `/users/u1/savedPredictions/bad$id..or.1500chars` failing `isValidId()`.
7. **String / Denial-of-Wallet overflow**: User `u1` creates `savedPredictions` with `matchTitle` length `> 160` or `notes` length `> 500`.
8. **Type confusion**: User `u1` creates `researchBookmarks` with `confidenceScore: "100"` (string instead of number) or out-of-range `150`.
9. **Client timestamp spoofing**: User `u1` submits `createdAt: Timestamp(2020-01-01)` instead of `request.time`.
10. **Immutable field tampering**: User `u1` updates `savedPredictions/p1` attempting to mutate `ownerId` or `createdAt`.
11. **Terminal state bypass**: User `u1` attempts to update `researchBookmarks/b1` after `outcomeStatus` reached `'accurate'` or `'inaccurate'`.
12. **Blanket / unowned list query**: User `u2` queries `savedPredictions` under `/users/u1` or expects unfiltered collection reads.
