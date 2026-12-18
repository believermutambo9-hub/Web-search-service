import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import type { PredictionCardData, ResearchSearchPreset } from '../types/chat.ts';

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || 'item_1';
}

function clampString(value: string, minLen: number, maxLen: number, fallback: string): string {
  const trimmed = (value || '').trim();
  if (trimmed.length < minLen) return fallback.slice(0, maxLen);
  return trimmed.slice(0, maxLen);
}

export interface FirestoreSavedPrediction {
  id: string;
  ownerId: string;
  matchTitle: string;
  competition: string;
  kickoff: string;
  bestPick: string;
  confidence: string;
  decision: 'STRONG PICK' | 'LEAN' | 'NO PICK';
  status: 'active' | 'archived';
  notes?: string;
  updatedAtMs?: number;
}

export async function ensureUserProfile(params: {
  uid: string;
  displayName?: string | null;
  preferredTheme?: 'light' | 'dark';
  preferredPreset?: ResearchSearchPreset;
}): Promise<void> {
  const safeUid = sanitizeId(params.uid);
  const path = `users/${safeUid}`;
  const ref = doc(db, 'users', safeUid);
  const theme = params.preferredTheme === 'dark' ? 'dark' : 'light';
  const preset: ResearchSearchPreset =
    params.preferredPreset && ['all', 'academic', 'news', 'code', 'stats'].includes(params.preferredPreset)
      ? params.preferredPreset
      : 'all';

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      const payload: Record<string, unknown> = {
        uid: safeUid,
        preferredTheme: theme,
        preferredPreset: preset,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (params.displayName && params.displayName.trim()) {
        payload.displayName = clampString(params.displayName, 1, 120, 'Analyst');
      }
      await setDoc(ref, payload);
    } else {
      const current = existing.data();
      if (current.preferredTheme !== theme || current.preferredPreset !== preset) {
        await updateDoc(ref, {
          preferredTheme: theme,
          preferredPreset: preset,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function syncSavedPredictionToFirestore(
  uid: string,
  card: PredictionCardData,
): Promise<string> {
  const safeUid = sanitizeId(uid);
  const matchTitle = clampString(
    `${card.homeTeam.name} vs ${card.awayTeam.name}`,
    3,
    160,
    'Match Prediction',
  );
  const predictionId = sanitizeId(
    `${card.homeTeam.name}_${card.awayTeam.name}_${card.kickoff || 'upcoming'}`,
  );
  const path = `users/${safeUid}/savedPredictions/${predictionId}`;

  await ensureUserProfile({ uid: safeUid });

  const decision =
    card.decision === 'STRONG PICK' || card.decision === 'LEAN' || card.decision === 'NO PICK'
      ? card.decision
      : 'LEAN';

  try {
    const docRef = doc(db, 'users', safeUid, 'savedPredictions', predictionId);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      await updateDoc(docRef, {
        notes: clampString(card.analysis || '', 0, 500, ''),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        ownerId: safeUid,
        matchTitle,
        competition: clampString(card.competition || 'Football', 2, 100, 'Football'),
        kickoff: clampString(card.kickoff || 'Upcoming', 1, 80, 'Upcoming'),
        bestPick: clampString(
          card.bestEvidencePick?.selection || card.picks?.primary?.value || 'Match Pick',
          1,
          140,
          'Match Pick',
        ),
        confidence: clampString(
          card.bestEvidencePick?.confidence || card.picks?.primary?.confidence || 'Moderate',
          1,
          40,
          'Moderate',
        ),
        decision,
        status: 'active',
        notes: clampString(card.analysis || '', 0, 500, ''),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    return predictionId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteSavedPredictionFromFirestore(
  uid: string,
  predictionId: string,
): Promise<void> {
  const safeUid = sanitizeId(uid);
  const safePredId = sanitizeId(predictionId);
  const path = `users/${safeUid}/savedPredictions/${safePredId}`;
  try {
    await deleteDoc(doc(db, 'users', safeUid, 'savedPredictions', safePredId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeUserSavedPredictions(
  uid: string,
  onData: (rows: FirestoreSavedPrediction[]) => void,
): () => void {
  const safeUid = sanitizeId(uid);
  const path = `users/${safeUid}/savedPredictions`;
  const q = query(
    collection(db, 'users', safeUid, 'savedPredictions'),
    where('ownerId', '==', safeUid),
    limit(50),
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: FirestoreSavedPrediction[] = snapshot.docs.map((d) => {
        const data = d.data();
        const ts = data.updatedAt as { toMillis?: () => number } | undefined;
        return {
          id: d.id,
          ownerId: String(data.ownerId || safeUid),
          matchTitle: String(data.matchTitle || ''),
          competition: String(data.competition || ''),
          kickoff: String(data.kickoff || ''),
          bestPick: String(data.bestPick || ''),
          confidence: String(data.confidence || ''),
          decision:
            data.decision === 'STRONG PICK' || data.decision === 'NO PICK'
              ? data.decision
              : 'LEAN',
          status: data.status === 'archived' ? 'archived' : 'active',
          notes: typeof data.notes === 'string' ? data.notes : undefined,
          updatedAtMs: typeof ts?.toMillis === 'function' ? ts.toMillis() : 0,
        };
      });
      items.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
      onData(items);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    },
  );
}
