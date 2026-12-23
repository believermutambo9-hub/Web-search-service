import express, { type Request, type Response } from 'express';
import {
  createBookingCodeSlip,
  deleteBookingCodeSlip,
  getBookingCodeSlip,
  listRecentBookingCodes,
} from '../services/bookingCodeService.ts';
import { createBookmakerAdapters } from '../services/bookmakerAdapters.ts';
import { extractPgErrorMessage, pool } from '../src/db/index.ts';
import {
  isValidBookingCode,
  normalizeBookingCode,
  validateSlipLegs,
  validateSlipType,
  validateStakeAmount,
} from '../src/lib/bookingCode.ts';
import { createUniversalResolveRouter } from './universalBookingCodes.ts';

const router = express.Router();
const bookmakerAdapters = createBookmakerAdapters(pool);

// Mount universal booking code routes BEFORE /:code so /universal and /bookmakers match first.
router.use('/', createUniversalResolveRouter(pool, bookmakerAdapters));

// POST /api/booking-codes
router.post('/', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const legCheck = validateSlipLegs(body.legs);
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

    const slip = await createBookingCodeSlip({
      legs: legCheck.legs,
      slipType: slipTypeCheck.slipType,
      stakeAmount: stakeCheck.stakeAmount,
      codeLength,
      ttlHours: Number.isFinite(ttlHoursRaw) ? ttlHoursRaw : undefined,
    });

    return res.status(201).json({ ok: true, ...slip });
  } catch (err) {
    console.error('[booking-codes] create:', extractPgErrorMessage(err));
    return res.status(500).json({
      ok: false,
      error: 'Unable to save booking code right now. Please retry.',
    });
  }
});

// GET /api/booking-codes
router.get('/', async (req: Request, res: Response) => {
  try {
    const limitRaw = Number.parseInt(String(req.query.limit ?? '20'), 10);
    const items = await listRecentBookingCodes(Number.isFinite(limitRaw) ? limitRaw : 20);
    return res.json({ ok: true, items });
  } catch (err) {
    console.error('[booking-codes] list:', extractPgErrorMessage(err));
    return res.status(500).json({
      ok: false,
      error: 'Unable to load booking codes right now.',
    });
  }
});

// GET /api/booking-codes/:code
router.get('/:code', async (req: Request, res: Response) => {
  try {
    const normalized = normalizeBookingCode(String(req.params.code || ''));
    if (!isValidBookingCode(normalized)) {
      return res.status(400).json({ ok: false, error: 'Invalid booking code format.' });
    }
    const slip = await getBookingCodeSlip(normalized);
    if (!slip) {
      return res.status(404).json({ ok: false, error: `Booking code "${normalized}" not found.` });
    }
    if (slip.expired) {
      return res.status(410).json({
        ok: false,
        error: `Booking code "${normalized}" has expired.`,
        expiresAtUtc: slip.expiresAtUtc,
      });
    }
    return res.json({ ok: true, ...slip });
  } catch (err) {
    console.error('[booking-codes] lookup:', extractPgErrorMessage(err));
    return res.status(500).json({
      ok: false,
      error: 'Unable to look up booking code right now.',
    });
  }
});

// DELETE /api/booking-codes/:code
router.delete('/:code', async (req: Request, res: Response) => {
  try {
    const normalized = normalizeBookingCode(String(req.params.code || ''));
    if (!isValidBookingCode(normalized)) {
      return res.status(400).json({ ok: false, error: 'Invalid booking code format.' });
    }
    const deleted = await deleteBookingCodeSlip(normalized);
    if (!deleted) {
      return res.status(404).json({ ok: false, error: `Booking code "${normalized}" not found.` });
    }
    return res.json({ ok: true, deleted: normalized });
  } catch (err) {
    console.error('[booking-codes] delete:', extractPgErrorMessage(err));
    return res.status(500).json({
      ok: false,
      error: 'Unable to delete booking code right now.',
    });
  }
});

export default router;
