import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import {
  createUniversalBookingCodeSlip,
  deleteUniversalBookingCodeSlip,
  listRecentUniversalBookingCodes,
} from '../services/bookingCodeService.ts';
import { createBookmakerAdapters } from '../services/bookmakerAdapters.ts';
import { extractPgErrorMessage } from '../src/db/index.ts';
import {
  isValidBookingCode,
  normalizeBookingCode,
  validateSlipType,
  validateStakeAmount,
} from '../src/lib/bookingCode.ts';
import {
  validateUniversalLegs,
  type UniversalSlipLeg,
} from '../src/lib/universalBooking.ts';

export type LiveLegStatus = 'OPEN' | 'LIVE' | 'SUSPENDED' | 'FT';

function mapDbStatusToSlipStatus(rawStatus: string | null | undefined, kickoffUtc: string): LiveLegStatus {
  const s = String(rawStatus || '').trim().toUpperCase();
  if (['FT', 'FINISHED', 'AET', 'PEN', 'AWARDED', 'COMPLETE', 'COMPLETED'].includes(s)) return 'FT';
  if (['LIVE', 'IN_PLAY', 'INPLAY', '1H', 'HT', '2H', 'ET', 'BT', 'P'].includes(s)) return 'LIVE';
  if (['SUSPENDED', 'PAUSED', 'INTERRUPTED', 'POSTPONED', 'CANCELLED', 'ABANDONED', 'LOCKED'].includes(s)) {
    return 'SUSPENDED';
  }
  const koMs = new Date(kickoffUtc).getTime();
  if (Number.isFinite(koMs)) {
    const elapsedMin = (Date.now() - koMs) / 60_000;
    if (elapsedMin >= 130) return 'FT';
    if (elapsedMin >= 0) return 'LIVE';
  }
  return 'OPEN';
}

async function verifyLegStatusesFromDb(
  dbPool: Pool,
  legs: UniversalSlipLeg[]
): Promise<Array<{ leg: UniversalSlipLeg; status: LiveLegStatus; matchedDbId: string | null; checkedAtUtc: string }>> {
  const nowIso = new Date().toISOString();
  return Promise.all(
    legs.map(async (leg) => {
      let dbStatus: string | null = null;
      let matchedDbId: string | null = null;
      try {
        const res = await dbPool.query<{ match_id: string; status: string }>(
          `SELECT m.match_id, m.status
             FROM matches m
            WHERE LOWER(m.home_name) = LOWER($1)
              AND LOWER(m.away_name) = LOWER($2)
              AND m.kickoff_utc BETWEEN ($3::timestamptz - INTERVAL '24 hours')
                                    AND ($3::timestamptz + INTERVAL '24 hours')
            ORDER BY ABS(EXTRACT(EPOCH FROM (m.kickoff_utc - $3::timestamptz))) ASC
            LIMIT 1`,
          [leg.homeTeam, leg.awayTeam, leg.kickoffUtc]
        );
        if (res.rows.length > 0) {
          matchedDbId = String(res.rows[0].match_id);
          dbStatus = res.rows[0].status;
        }
      } catch {
        // Fall back to kickoff-window verification if archive lookup is unavailable
      }
      return {
        leg,
        status: mapDbStatusToSlipStatus(dbStatus, leg.kickoffUtc),
        matchedDbId,
        checkedAtUtc: nowIso,
      };
    })
  );
}

export function createUniversalSlipsV1Router(dbPool: Pool): Router {
  const router = Router();
  const adapters = createBookmakerAdapters(dbPool);

  // GET /api/v1/slips/universal/bookmakers
  router.get('/universal/bookmakers', (_req: Request, res: Response) => {
    const items = Array.from(adapters.keys()).map((id) => ({
      bookmakerId: id,
      liveFeedConfigured: id === 'apex90',
    }));
    return res.json({ ok: true, bookmakers: items });
  });

  // POST /api/v1/slips/universal
  router.post('/universal', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const legCheck = validateUniversalLegs(body.legs);
      if (!legCheck.ok) {
        return res.status(400).json({ ok: false, error: legCheck.error });
      }
      const slipTypeCheck = validateSlipType(body.slipType);
      if (!slipTypeCheck.ok) {
        return res.status(400).json({ ok: false, error: slipTypeCheck.error });
      }
      const stakeCheck = validateStakeAmount(body.stakeAmount);
      if (!stakeCheck.ok) {
        return res.status(400).json({ ok: false, error: stakeCheck.error });
      }

      // Clamp universal code length cleanly to 6–8 chars per spec (default 7)
      const requestedLen = Number(body.length);
      const codeLength =
        Number.isInteger(requestedLen) && requestedLen >= 6 && requestedLen <= 8
          ? requestedLen
          : 7;

      const ttlHoursRaw = body.ttlHours !== undefined ? Number(body.ttlHours) : undefined;
      const slip = await createUniversalBookingCodeSlip({
        legs: legCheck.legs,
        slipType: slipTypeCheck.slipType,
        stakeAmount: stakeCheck.stakeAmount,
        codeLength,
        ttlHours: Number.isFinite(ttlHoursRaw) ? ttlHoursRaw : 48,
      });

      const verified = await verifyLegStatusesFromDb(dbPool, slip.legs);
      return res.status(201).json({
        ok: true,
        ...slip,
        legs: verified.map((v) => ({
          ...v.leg,
          liveStatus: v.status,
          canonicalMatchId: v.matchedDbId ?? v.leg.canonicalMatchId,
        })),
      });
    } catch (err) {
      console.error('[v1/slips/universal] create:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to create universal booking code right now.',
      });
    }
  });

  // GET /api/v1/slips/universal (recent list)
  router.get('/universal', async (req: Request, res: Response) => {
    try {
      const limitRaw = Number.parseInt(String(req.query.limit ?? '20'), 10);
      const items = await listRecentUniversalBookingCodes(Number.isFinite(limitRaw) ? limitRaw : 20);
      return res.json({ ok: true, items });
    } catch (err) {
      console.error('[v1/slips/universal] list:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to load universal booking codes right now.',
      });
    }
  });

  // GET /api/v1/slips/universal/:code/stream (SSE live match status verification)
  router.get('/universal/:code/stream', async (req: Request, res: Response) => {
    const code = normalizeBookingCode(String(req.params.code || ''));
    if (!isValidBookingCode(code)) {
      return res.status(400).json({ ok: false, error: 'Invalid universal booking code format.' });
    }

    let slipLegs: UniversalSlipLeg[];
    try {
      const slipRes = await dbPool.query<{ legs_json: UniversalSlipLeg[]; expires_at_utc: string }>(
        `SELECT legs_json, expires_at_utc FROM universal_booking_codes WHERE code = $1 LIMIT 1`,
        [code]
      );
      if (slipRes.rowCount === 0) {
        return res.status(404).json({ ok: false, error: `Universal booking code "${code}" not found.` });
      }
      if (new Date(slipRes.rows[0].expires_at_utc).getTime() <= Date.now()) {
        return res.status(410).json({ ok: false, error: `Universal booking code "${code}" has expired.` });
      }
      slipLegs = slipRes.rows[0].legs_json;
    } catch (err) {
      console.error('[v1/slips/universal] stream init:', extractPgErrorMessage(err));
      return res.status(500).json({ ok: false, error: 'Unable to start live status stream.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const sendStatuses = async () => {
      if (closed) return;
      try {
        const verified = await verifyLegStatusesFromDb(dbPool, slipLegs);
        if (closed) return;
        const payload = {
          code,
          checkedAtUtc: new Date().toISOString(),
          statuses: verified.map((v, index) => ({
            index,
            homeTeam: v.leg.homeTeam,
            awayTeam: v.leg.awayTeam,
            marketKey: v.leg.marketKey,
            selectionKey: v.leg.selectionKey,
            status: v.status,
            matchedDbId: v.matchedDbId,
          })),
        };
        res.write(`event: status\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        if (!closed) {
          res.write(`event: heartbeat\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
        }
      }
    };

    void sendStatuses();
    const interval = setInterval(() => {
      void sendStatuses();
    }, 15_000);

    // Node 22: listen on res 'close' rather than req 'close'
    res.on('close', () => {
      closed = true;
      clearInterval(interval);
    });
  });

  // GET /api/v1/slips/universal/:code/mappings
  router.get('/universal/:code/mappings', async (req: Request, res: Response) => {
    try {
      const code = normalizeBookingCode(String(req.params.code || ''));
      if (!isValidBookingCode(code)) {
        return res.status(400).json({ ok: false, error: 'Invalid universal booking code format.' });
      }
      const mappingRes = await dbPool.query(
        `SELECT universal_code, bookmaker_id, native_code, resolved_legs, mapped_odds, updated_at_utc
           FROM booking_code_mappings
          WHERE universal_code = $1
          ORDER BY updated_at_utc DESC`,
        [code]
      );
      return res.json({
        ok: true,
        code,
        mappings: mappingRes.rows.map((r) => ({
          universalCode: r.universal_code,
          bookmakerId: r.bookmaker_id,
          nativeCode: r.native_code,
          resolvedLegs: r.resolved_legs,
          mappedOdds: r.mapped_odds !== null && r.mapped_odds !== undefined ? Number(r.mapped_odds) : null,
          updatedAtUtc: r.updated_at_utc,
        })),
      });
    } catch (err) {
      console.error('[v1/slips/universal] mappings:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to load booking code mappings right now.',
      });
    }
  });

  // GET /api/v1/slips/universal/:code?bookmaker=apex90|sportybet|betway|1xbet
  router.get('/universal/:code', async (req: Request, res: Response) => {
    try {
      const code = normalizeBookingCode(String(req.params.code || ''));
      if (!isValidBookingCode(code)) {
        return res.status(400).json({ ok: false, error: 'Invalid universal booking code format.' });
      }

      const targetBookmaker = String(req.query.bookmaker || 'apex90')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 32) || 'apex90';

      const slipRes = await dbPool.query(
        `UPDATE universal_booking_codes
            SET access_count = access_count + 1
          WHERE code = $1
          RETURNING code, legs_json, slip_type, baseline_odds, stake_amount, created_at_utc, expires_at_utc, access_count`,
        [code]
      );

      if (slipRes.rowCount === 0) {
        return res.status(404).json({ ok: false, error: `Universal booking code "${code}" not found.` });
      }

      const slip = slipRes.rows[0];
      const expiresAtUtc = new Date(slip.expires_at_utc);
      if (expiresAtUtc.getTime() <= Date.now()) {
        return res.status(410).json({
          ok: false,
          error: `Universal booking code "${slip.code}" has expired.`,
          expiresAtUtc: expiresAtUtc.toISOString(),
        });
      }

      const canonicalLegs: UniversalSlipLeg[] = slip.legs_json;
      const verified = await verifyLegStatusesFromDb(dbPool, canonicalLegs);
      const adapter = adapters.get(targetBookmaker);

      let nativeCode: string | null = null;
      let liveMappedOdds: number | null = null;
      let resolvedLegs: Array<{
        canonical: UniversalSlipLeg;
        liveStatus: LiveLegStatus;
        mapped: Awaited<ReturnType<NonNullable<typeof adapter>['resolveLeg']>>;
      }> | null = null;

      if (adapter) {
        const mappedEntries = await Promise.all(
          verified.map(async (v) => {
            const mapped = await adapter.resolveLeg(v.leg);
            return {
              canonical: v.leg,
              liveStatus: v.status,
              mapped,
            };
          })
        );
        resolvedLegs = mappedEntries;

        const openOdds = mappedEntries
          .filter((r) => r.mapped.found && r.mapped.status === 'OPEN' && r.mapped.liveOdds)
          .reduce((acc, r) => acc * (r.mapped.liveOdds ?? 1), 1);

        liveMappedOdds = openOdds > 1 ? Number(openOdds.toFixed(4)) : null;
        nativeCode = adapter.exportNativeCode ? await adapter.exportNativeCode(mappedEntries) : null;

        await dbPool.query(
          `INSERT INTO booking_code_mappings (universal_code, bookmaker_id, native_code, resolved_legs, mapped_odds, updated_at_utc)
           VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
           ON CONFLICT (universal_code, bookmaker_id)
           DO UPDATE SET
             native_code = EXCLUDED.native_code,
             resolved_legs = EXCLUDED.resolved_legs,
             mapped_odds = EXCLUDED.mapped_odds,
             updated_at_utc = NOW()`,
          [
            code,
            targetBookmaker,
            nativeCode,
            JSON.stringify(mappedEntries),
            liveMappedOdds !== null ? liveMappedOdds.toFixed(4) : null,
          ]
        );
      }

      return res.json({
        ok: true,
        ruleset_version: 'v1',
        code: slip.code,
        bookmaker: adapter ? targetBookmaker : 'apex90',
        nativeCode,
        slipType: slip.slip_type,
        baselineOdds: Number(slip.baseline_odds),
        stakeAmount: slip.stake_amount !== null && slip.stake_amount !== undefined ? Number(slip.stake_amount) : null,
        liveMappedOdds,
        accessCount: slip.access_count,
        createdAtUtc: new Date(slip.created_at_utc).toISOString(),
        expiresAtUtc: expiresAtUtc.toISOString(),
        streamUrl: `/api/v1/slips/universal/${slip.code}/stream`,
        // Canonical, vendor-agnostic legs only (Rule 4)
        legs: verified.map((v) => ({
          ...v.leg,
          liveStatus: v.status,
          canonicalMatchId: v.matchedDbId ?? v.leg.canonicalMatchId,
        })),
        // Optional adapter mappings attached separately (Rule 4)
        adapterMappings: adapter && resolvedLegs
          ? {
              bookmakerId: targetBookmaker,
              nativeCode,
              liveMappedOdds,
              legs: resolvedLegs.map((entry, legIndex) => ({
                legIndex,
                mapped: entry.mapped,
              })),
            }
          : null,
      });
    } catch (err) {
      console.error('[v1/slips/universal] get:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to load universal booking code right now.',
      });
    }
  });

  // DELETE /api/v1/slips/universal/:code (cascades to booking_code_mappings)
  router.delete('/universal/:code', async (req: Request, res: Response) => {
    try {
      const code = normalizeBookingCode(String(req.params.code || ''));
      if (!isValidBookingCode(code)) {
        return res.status(400).json({ ok: false, error: 'Invalid universal booking code format.' });
      }
      const deleted = await deleteUniversalBookingCodeSlip(code);
      if (!deleted) {
        return res.status(404).json({ ok: false, error: `Universal booking code "${code}" not found.` });
      }
      return res.json({ ok: true, deleted: code });
    } catch (err) {
      console.error('[v1/slips/universal] delete:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to delete universal booking code right now.',
      });
    }
  });

  return router;
}
