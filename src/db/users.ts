import { and, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { savedPredictions, users } from './schema.ts';

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName?: string | null,
) {
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName ?? null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName: displayName ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database error in getOrCreateUser:', error);
    throw new Error('Failed to sync user profile.', { cause: error });
  }
}

export async function listSavedPredictionsForUid(uid: string) {
  try {
    const rows = await db
      .select({
        id: savedPredictions.id,
        matchTitle: savedPredictions.matchTitle,
        competition: savedPredictions.competition,
        kickoff: savedPredictions.kickoff,
        riskLevel: savedPredictions.riskLevel,
        bestPick: savedPredictions.bestPick,
        confidence: savedPredictions.confidence,
        notes: savedPredictions.notes,
        cardPayloadJson: savedPredictions.cardPayloadJson,
        createdAt: savedPredictions.createdAt,
      })
      .from(savedPredictions)
      .innerJoin(users, eq(savedPredictions.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(savedPredictions.createdAt));

    return rows;
  } catch (error) {
    console.error('Database error in listSavedPredictionsForUid:', error);
    throw new Error('Failed to load saved predictions.', { cause: error });
  }
}

export async function savePredictionForUser(params: {
  uid: string;
  email: string;
  displayName?: string | null;
  matchTitle: string;
  competition: string;
  kickoff: string;
  riskLevel: string;
  bestPick: string;
  confidence: string;
  notes?: string;
  cardPayloadJson: string;
}) {
  try {
    const userRow = await getOrCreateUser(params.uid, params.email, params.displayName);
    const inserted = await db
      .insert(savedPredictions)
      .values({
        userId: userRow.id,
        matchTitle: params.matchTitle,
        competition: params.competition,
        kickoff: params.kickoff,
        riskLevel: params.riskLevel,
        bestPick: params.bestPick,
        confidence: params.confidence,
        notes: params.notes ?? '',
        cardPayloadJson: params.cardPayloadJson,
      })
      .returning();

    return inserted[0];
  } catch (error) {
    console.error('Database error in savePredictionForUser:', error);
    throw new Error('Failed to save match prediction.', { cause: error });
  }
}

export async function deleteSavedPredictionForUid(uid: string, predictionId: number) {
  try {
    const userRow = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);

    if (!userRow[0]) {
      return false;
    }

    const deleted = await db
      .delete(savedPredictions)
      .where(
        and(
          eq(savedPredictions.id, predictionId),
          eq(savedPredictions.userId, userRow[0].id),
        ),
      )
      .returning({ id: savedPredictions.id });

    return deleted.length > 0;
  } catch (error) {
    console.error('Database error in deleteSavedPredictionForUid:', error);
    throw new Error('Failed to remove saved prediction.', { cause: error });
  }
}
