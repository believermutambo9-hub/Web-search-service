/**
 * Dirty Dozen Security Rule Verification Harness (Phase 0 Reference)
 * Targets the collections declared in firebase-blueprint.json against firestore.rules.
 * Run with @firebase/rules-unit-testing when the Firestore Emulator is active.
 */

export const DIRTY_DOZEN_PAYLOADS = [
  {
    name: '1. Unauthenticated read on /users/u1',
    auth: null,
    operation: 'get',
    path: 'users/u1',
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '2. Unverified email write on /users/u1',
    auth: { uid: 'u1', token: { email_verified: false } },
    operation: 'create',
    path: 'users/u1',
    payload: { uid: 'u1', preferredTheme: 'light', preferredPreset: 'all' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '3. Cross-user IDOR read on /users/u1/savedPredictions/p1',
    auth: { uid: 'u2', token: { email_verified: true } },
    operation: 'get',
    path: 'users/u1/savedPredictions/p1',
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '4. Owner spoofing on savedPredictions create',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1/savedPredictions/p1',
    payload: { ownerId: 'u2', matchTitle: 'Arsenal vs Chelsea' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '5. Shadow field injection (isAdmin: true)',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1',
    payload: { uid: 'u1', preferredTheme: 'dark', preferredPreset: 'all', isAdmin: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '6. Invalid path ID poisoning',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1/savedPredictions/invalid$id..123',
    payload: { ownerId: 'u1' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '7. Oversized matchTitle string overflow (>160 chars)',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1/savedPredictions/p1',
    payload: { ownerId: 'u1', matchTitle: 'A'.repeat(200) },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '8. Out-of-range confidenceScore / type confusion',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1/researchBookmarks/b1',
    payload: { ownerId: 'u1', confidenceScore: 150 },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '9. Client timestamp spoofing on create',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'create',
    path: 'users/u1',
    payload: {
      uid: 'u1',
      preferredTheme: 'light',
      preferredPreset: 'all',
      createdAt: '2020-01-01T00:00:00Z',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '10. Immutable ownerId mutation on update',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'update',
    path: 'users/u1/savedPredictions/p1',
    payload: { ownerId: 'u2' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '11. Terminal state re-write after outcomeStatus accurate',
    auth: { uid: 'u1', token: { email_verified: true } },
    operation: 'update',
    path: 'users/u1/researchBookmarks/b1',
    payload: { outcomeStatus: 'inaccurate' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '12. Unauthorized list query across another user subcollection',
    auth: { uid: 'u2', token: { email_verified: true } },
    operation: 'list',
    path: 'users/u1/savedPredictions',
    expected: 'PERMISSION_DENIED',
  },
] as const;
