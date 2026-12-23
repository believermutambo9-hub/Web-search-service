import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import {
  createUniversalBookingCodeSlip,
  deleteUniversalBookingCodeSlip,
  listRecentUniversalBookingCodes,
} from '../services/bookingCodeService.ts';
import { extractPgErrorMessage } from '../src/db/index.ts';
import {
  isValidBookingCode,
  normalizeBookingCode,
  validateSlipType,
  validateStakeAmount,
} from '../src/lib/bookingCode.ts';
import {
  validateUniversalLegs,
  type BookmakerAdapter,
  type UniversalSlipLeg,
} from '../src/lib/universalBooking.ts';

export function createUniversalResolveRouter(
  db: Pool,
  adapters: Map<string, BookmakerAdapter>
): Router {
  const router = Router();

  // GET /api/booking-codes/bookmakers
  router.get('/bookmakers', (_req: Request, res: Response) => {
    const items = Array.from(adapters.keys()).map((id) => ({
      bookmakerId: id,
      liveFeedConfigured: id === 'apex90',
    }));
    return res.json({ ok: true, bookmakers: items });
  });

  // POST /api/booking-codes/universal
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

      const codeLengthRaw = Number(body.length);
      const codeLength =
        Number.isInteger(codeLengthRaw) && codeLengthRaw >= 4 && codeLengthRaw <= 12
          ? codeLengthRaw
          : 7;

      const ttlHoursRaw = body.ttlHours !== undefined ? Number(body.ttlHours) : undefined;

      const slip = await createUniversalBookingCodeSlip({
        legs: legCheck.legs,
        slipType: slipTypeCheck.slipType,
        stakeAmount: stakeCheck.stakeAmount,
        codeLength,
        ttlHours: Number.isFinite(ttlHoursRaw) ? ttlHoursRaw : undefined,
      });

      return res.status(201).json({ ok: true, ...slip });
    } catch (err) {
      console.error('[universal-booking-codes] create:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to save universal booking code right now.',
      });
    }
  });

  // GET /api/booking-codes/universal
  router.get('/universal', async (req: Request, res: Response) => {
    try {
      const limitRaw = Number.parseInt(String(req.query.limit ?? '20'), 10);
      const items = await listRecentUniversalBookingCodes(Number.isFinite(limitRaw) ? limitRaw : 20);
      return res.json({ ok: true, items });
    } catch (err) {
      console.error('[universal-booking-codes] list:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to list universal booking codes right now.',
      });
    }
  });

  // GET /api/booking-codes/universal/:code/mappings
  router.get('/universal/:code/mappings', async (req: Request, res: Response) => {
    try {
      const code = normalizeBookingCode(String(req.params.code || ''));
      if (!isValidBookingCode(code)) {
        return res.status(400).json({ ok: false, error: 'Invalid universal booking code format.' });
      }
      const mappingRes = await db.query(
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
      console.error('[universal-booking-codes] mappings:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to load booking code mappings right now.',
      });
    }
  });

  // GET /api/booking-codes/universal/:code?bookmaker=apex90|sportybet|betway|1xbet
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

      const slipRes = await db.query(
        `UPDATE universal_booking_codes
            SET access_count = access_count + 1
          WHERE code = $1
          RETURNING code, legs_json, slip_type, baseline_odds, stake_amount, created_at_utc, expires_at_utc, access_count`,
        [code]
      );

      if (slipRes.rowCount === 0) {
        return res.status(404).json({ ok: false, error: 'Universal booking code not found' });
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
      const adapter = adapters.get(targetBookmaker);

      // If no adapter requested or unsupported, return the raw universal slip
      if (!adapter) {
        return res.json({
          ok: true,
          code: slip.code,
          universal: true,
          bookmaker: 'apex90',
          slipType: slip.slip_type,
          baselineOdds: Number(slip.baseline_odds),
          stakeAmount: slip.stake_amount !== null && slip.stake_amount !== undefined ? Number(slip.stake_amount) : null,
          accessCount: slip.access_count,
          expiresAtUtc: expiresAtUtc.toISOString(),
          legs: canonicalLegs,
        });
      }

      // Resolve each canonical leg into the target bookmaker's format
      const resolvedLegs = await Promise.all(
        canonicalLegs.map(async (leg) => ({
          canonical: leg,
          mapped: await adapter.resolveLeg(leg),
        }))
      );

      const openOdds = resolvedLegs
        .filter((r) => r.mapped.found && r.mapped.status === 'OPEN' && r.mapped.liveOdds)
        .reduce((acc, r) => acc * (r.mapped.liveOdds ?? 1), 1);

      const nativeCode = adapter.exportNativeCode
        ? await adapter.exportNativeCode(resolvedLegs)
        : null;

      await db.query(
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
          JSON.stringify(resolvedLegs),
          openOdds > 1 ? openOdds.toFixed(4) : null,
        ]
      );

      return res.json({
        ok: true,
        code: slip.code,
        bookmaker: targetBookmaker,
        nativeCode,
        slipType: slip.slip_type,
        baselineOdds: Number(slip.baseline_odds),
        stakeAmount: slip.stake_amount !== null && slip.stake_amount !== undefined ? Number(slip.stake_amount) : null,
        liveMappedOdds: openOdds > 1 ? Number(openOdds.toFixed(4)) : null,
        accessCount: slip.access_count,
        expiresAtUtc: expiresAtUtc.toISOString(),
        legs: resolvedLegs,
      });
    } catch (err) {
      console.error('[universal-booking-codes] resolve:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to resolve universal booking code right now.',
      });
    }
  });

  // POST /api/booking-codes/native/export
  router.post('/native/export', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const bookmakerId = String(body.bookmakerId || 'sportybet')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 32);
      const adapter = adapters.get(bookmakerId);
      if (!adapter) {
        return res.status(400).json({ ok: false, error: `Unsupported bookmaker "${bookmakerId}".` });
      }

      const rawNativeCode = typeof body.nativeCode === 'string' ? body.nativeCode.trim().toUpperCase() : '';
      if (rawNativeCode && !/^[A-Z0-9_-]{3,40}$/.test(rawNativeCode)) {
        return res.status(400).json({ ok: false, error: 'nativeCode must be 3-40 alphanumeric characters.' });
      }

      let universalCode = '';
      let canonicalLegs: UniversalSlipLeg[] = [];
      let slipType = 'MULTIPLE';
      let baselineOdds = 1.01;
      let expiresAtUtc = '';

      if (typeof body.universalCode === 'string' && body.universalCode.trim()) {
        const normalized = normalizeBookingCode(body.universalCode);
        if (!isValidBookingCode(normalized)) {
          return res.status(400).json({ ok: false, error: 'Invalid universalCode format.' });
        }
        const existing = await db.query(
          `SELECT code, legs_json, slip_type, baseline_odds, expires_at_utc
             FROM universal_booking_codes WHERE code = $1 LIMIT 1`,
          [normalized]
        );
        if (existing.rowCount === 0) {
          return res.status(404).json({ ok: false, error: `Universal code "${normalized}" not found.` });
        }
        const row = existing.rows[0];
        universalCode = row.code;
        canonicalLegs = row.legs_json;
        slipType = row.slip_type;
        baselineOdds = Number(row.baseline_odds);
        expiresAtUtc = new Date(row.expires_at_utc).toISOString();
      } else {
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
        const created = await createUniversalBookingCodeSlip({
          legs: legCheck.legs,
          slipType: slipTypeCheck.slipType,
          stakeAmount: stakeCheck.stakeAmount,
          codeLength: 7,
        });
        universalCode = created.code;
        canonicalLegs = created.legs;
        slipType = created.slipType;
        baselineOdds = created.baselineOdds;
        expiresAtUtc = created.expiresAtUtc;
      }

      const resolvedLegs = await Promise.all(
        canonicalLegs.map(async (leg) => ({
          canonical: leg,
          mapped: await adapter.resolveLeg(leg),
        }))
      );

      const openOdds = resolvedLegs
        .filter((r) => r.mapped.found && r.mapped.status === 'OPEN' && r.mapped.liveOdds)
        .reduce((acc, r) => acc * (r.mapped.liveOdds ?? 1), 1);

      const adapterNativeCode = adapter.exportNativeCode
        ? await adapter.exportNativeCode(resolvedLegs)
        : null;
      const storedNativeCode = rawNativeCode || adapterNativeCode || null;

      await db.query(
        `INSERT INTO booking_code_mappings (universal_code, bookmaker_id, native_code, resolved_legs, mapped_odds, updated_at_utc)
         VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
         ON CONFLICT (universal_code, bookmaker_id)
         DO UPDATE SET
           native_code = COALESCE(EXCLUDED.native_code, booking_code_mappings.native_code),
           resolved_legs = EXCLUDED.resolved_legs,
           mapped_odds = EXCLUDED.mapped_odds,
           updated_at_utc = NOW()`,
        [
          universalCode,
          bookmakerId,
          storedNativeCode,
          JSON.stringify(resolvedLegs),
          openOdds > 1 ? openOdds.toFixed(4) : null,
        ]
      );

      const shareLines = [
        `Apex 90 → ${bookmakerId.toUpperCase()} (${slipType}) · Universal: ${universalCode}`,
        ...(storedNativeCode ? [`Native Code: ${storedNativeCode}`] : []),
        '',
        ...resolvedLegs.map(
          (r) =>
            `${r.canonical.homeTeam} vs ${r.canonical.awayTeam} | ${r.canonical.marketKey} — ${r.canonical.selectionKey}${r.mapped.nativeMarketId ? ` [${r.mapped.nativeMarketId}:${r.mapped.nativeOutcomeId}]` : ''} @ ${Number(r.mapped.liveOdds ?? r.canonical.referenceOdds).toFixed(2)}`
        ),
        '',
        `Baseline Odds: ${baselineOdds.toFixed(2)}x`,
      ];

      return res.status(200).json({
        ok: true,
        universalCode,
        bookmakerId,
        nativeCode: storedNativeCode,
        livePartnerApiConnected: bookmakerId === 'apex90',
        slipType,
        baselineOdds,
        mappedOdds: openOdds > 1 ? Number(openOdds.toFixed(4)) : null,
        expiresAtUtc,
        resolvedLegs,
        shareText: shareLines.join('\n'),
      });
    } catch (err) {
      console.error('[booking-codes/native] export:', extractPgErrorMessage(err));
      return res.status(500).json({ ok: false, error: 'Unable to export native bookmaker share code.' });
    }
  });

  // POST /api/booking-codes/native/import
  router.post('/native/import', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const bookmakerId = String(body.bookmakerId || 'sportybet')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 32);
      const nativeCode = String(body.nativeCode || '').trim().toUpperCase();
      if (!adapters.has(bookmakerId)) {
        return res.status(400).json({ ok: false, error: `Unsupported bookmaker "${bookmakerId}".` });
      }
      if (!/^[A-Z0-9_-]{3,40}$/.test(nativeCode)) {
        return res.status(400).json({ ok: false, error: 'Enter a valid native share code (3-40 alphanumeric characters).' });
      }

      const adapter = adapters.get(bookmakerId)!;

      // Case 1: Link to an existing universalCode
      if (typeof body.universalCode === 'string' && body.universalCode.trim()) {
        const uCode = normalizeBookingCode(body.universalCode);
        if (!isValidBookingCode(uCode)) {
          return res.status(400).json({ ok: false, error: 'Invalid universalCode format.' });
        }
        const existing = await db.query(
          `SELECT code, legs_json, slip_type, baseline_odds, expires_at_utc
             FROM universal_booking_codes WHERE code = $1 LIMIT 1`,
          [uCode]
        );
        if (existing.rowCount === 0) {
          return res.status(404).json({ ok: false, error: `Universal code "${uCode}" not found.` });
        }
        const row = existing.rows[0];
        const canonicalLegs: UniversalSlipLeg[] = row.legs_json;
        const resolvedLegs = await Promise.all(
          canonicalLegs.map(async (leg) => ({ canonical: leg, mapped: await adapter.resolveLeg(leg) }))
        );
        await db.query(
          `INSERT INTO booking_code_mappings (universal_code, bookmaker_id, native_code, resolved_legs, mapped_odds, updated_at_utc)
           VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
           ON CONFLICT (universal_code, bookmaker_id)
           DO UPDATE SET
             native_code = EXCLUDED.native_code,
             resolved_legs = EXCLUDED.resolved_legs,
             updated_at_utc = NOW()`,
          [uCode, bookmakerId, nativeCode, JSON.stringify(resolvedLegs), null]
        );
        return res.status(200).json({
          ok: true,
          imported: true,
          universalCode: uCode,
          bookmakerId,
          nativeCode,
          slipType: row.slip_type,
          baselineOdds: Number(row.baseline_odds),
          expiresAtUtc: new Date(row.expires_at_utc).toISOString(),
          resolvedLegs,
        });
      }

      // Case 2: Import with canonical legs attached (creates universal slip + native link)
      if (Array.isArray(body.legs) && body.legs.length > 0) {
        const legCheck = validateUniversalLegs(body.legs);
        if (!legCheck.ok) {
          return res.status(400).json({ ok: false, error: legCheck.error });
        }
        const created = await createUniversalBookingCodeSlip({
          legs: legCheck.legs,
          codeLength: 7,
        });
        const resolvedLegs = await Promise.all(
          created.legs.map(async (leg) => ({ canonical: leg, mapped: await adapter.resolveLeg(leg) }))
        );
        await db.query(
          `INSERT INTO booking_code_mappings (universal_code, bookmaker_id, native_code, resolved_legs, mapped_odds, updated_at_utc)
           VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
           ON CONFLICT (universal_code, bookmaker_id)
           DO UPDATE SET
             native_code = EXCLUDED.native_code,
             resolved_legs = EXCLUDED.resolved_legs,
             updated_at_utc = NOW()`,
          [created.code, bookmakerId, nativeCode, JSON.stringify(resolvedLegs), null]
        );
        return res.status(201).json({
          ok: true,
          imported: true,
          universalCode: created.code,
          bookmakerId,
          nativeCode,
          slipType: created.slipType,
          baselineOdds: created.baselineOdds,
          expiresAtUtc: created.expiresAtUtc,
          resolvedLegs,
        });
      }

      // Case 3: Look up a previously saved/imported native share code in PostgreSQL
      const lookup = await db.query(
        `SELECT m.universal_code, m.bookmaker_id, m.native_code, m.resolved_legs, m.mapped_odds, m.updated_at_utc,
                u.slip_type, u.baseline_odds, u.expires_at_utc
           FROM booking_code_mappings m
           JOIN universal_booking_codes u ON u.code = m.universal_code
          WHERE m.bookmaker_id = $1 AND UPPER(m.native_code) = $2
          ORDER BY m.updated_at_utc DESC
          LIMIT 1`,
        [bookmakerId, nativeCode]
      );
      if (lookup.rowCount === 0) {
        return res.status(404).json({
          ok: false,
          error: `No saved mapping found for ${bookmakerId.toUpperCase()} code "${nativeCode}". Live external partner lookup requires API credentials — link it to a universal code or current slip legs to import.`,
        });
      }
      const r = lookup.rows[0];
      return res.json({
        ok: true,
        imported: false,
        universalCode: r.universal_code,
        bookmakerId: r.bookmaker_id,
        nativeCode: r.native_code,
        slipType: r.slip_type,
        baselineOdds: Number(r.baseline_odds),
        mappedOdds: r.mapped_odds !== null ? Number(r.mapped_odds) : null,
        expiresAtUtc: new Date(r.expires_at_utc).toISOString(),
        resolvedLegs: r.resolved_legs,
      });
    } catch (err) {
      console.error('[booking-codes/native] import:', extractPgErrorMessage(err));
      return res.status(500).json({ ok: false, error: 'Unable to import native bookmaker share code.' });
    }
  });

  // GET /api/booking-codes/native/:bookmaker/:nativeCode
  router.get('/native/:bookmaker/:nativeCode', async (req: Request, res: Response) => {
    try {
      const bookmakerId = String(req.params.bookmaker || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 32);
      const nativeCode = String(req.params.nativeCode || '').trim().toUpperCase();
      if (!bookmakerId || !/^[A-Z0-9_-]{3,40}$/.test(nativeCode)) {
        return res.status(400).json({ ok: false, error: 'Invalid bookmaker or native share code.' });
      }
      const lookup = await db.query(
        `SELECT m.universal_code, m.bookmaker_id, m.native_code, m.resolved_legs, m.mapped_odds, m.updated_at_utc,
                u.slip_type, u.baseline_odds, u.expires_at_utc
           FROM booking_code_mappings m
           JOIN universal_booking_codes u ON u.code = m.universal_code
          WHERE m.bookmaker_id = $1 AND UPPER(m.native_code) = $2
          ORDER BY m.updated_at_utc DESC
          LIMIT 1`,
        [bookmakerId, nativeCode]
      );
      if (lookup.rowCount === 0) {
        return res.status(404).json({
          ok: false,
          error: `Native ${bookmakerId.toUpperCase()} share code "${nativeCode}" not found.`,
        });
      }
      const r = lookup.rows[0];
      return res.json({
        ok: true,
        universalCode: r.universal_code,
        bookmakerId: r.bookmaker_id,
        nativeCode: r.native_code,
        slipType: r.slip_type,
        baselineOdds: Number(r.baseline_odds),
        mappedOdds: r.mapped_odds !== null ? Number(r.mapped_odds) : null,
        expiresAtUtc: new Date(r.expires_at_utc).toISOString(),
        resolvedLegs: r.resolved_legs,
      });
    } catch (err) {
      console.error('[booking-codes/native] lookup:', extractPgErrorMessage(err));
      return res.status(500).json({ ok: false, error: 'Unable to look up native share code.' });
    }
  });

  // DELETE /api/booking-codes/universal/:code (cascades to booking_code_mappings)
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
      console.error('[universal-booking-codes] delete:', extractPgErrorMessage(err));
      return res.status(500).json({
        ok: false,
        error: 'Unable to delete universal booking code right now.',
      });
    }
  });

  return router;
}
