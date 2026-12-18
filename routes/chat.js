/**
 * Apex 90 Unified Chat Router (`routes/chat.js`)
 * Handles `POST /api/chat` with support for:
 *  - Multi-image or single-image screenshot delegation -> 4-Check Verification Gate
 *  - Persistent multi-turn Q&A + activeFixtures + long-term memory recall (`apexBrain.js`)
 */

import { Router } from 'express';
import { runApexBrainChat } from '../services/apexBrain.js';
import { logger } from '../services/logger.js';
import { normalizeTargetMarketInput } from '../services/marketCatalog.js';

export function createChatRouter({ runScreenshotPredictPipeline, formatGeminiError }) {
  const router = Router();

  router.post('/chat', async (req, res) => {
    try {
      const {
        message,
        sessionId,
        history,
        activeFixtures,
        options,
        targetMarket,
        images,
        imageBase64,
        dataUrl,
        image,
        mimeType,
        fileName,
        screenshot,
      } = req.body ?? {};

      const hasMultiImages = Array.isArray(images) && images.length > 0;
      const rawScreenshotImage =
        typeof imageBase64 === 'string' && imageBase64.trim()
          ? imageBase64
          : typeof dataUrl === 'string' && dataUrl.trim()
            ? dataUrl
            : typeof image === 'string' && image.trim()
              ? image
              : screenshot && typeof screenshot === 'object' && typeof screenshot.imageBase64 === 'string'
                ? screenshot.imageBase64
                : '';

      if (hasMultiImages || rawScreenshotImage) {
        const rawTarget =
          targetMarket !== undefined
            ? targetMarket
            : options && typeof options === 'object'
              ? options.targetMarket
              : null;
        const out = await runScreenshotPredictPipeline({
          images: hasMultiImages ? images : undefined,
          imageBase64: rawScreenshotImage,
          mimeType:
            typeof mimeType === 'string' && mimeType
              ? mimeType
              : screenshot && typeof screenshot === 'object'
                ? screenshot.mimeType
                : '',
          fileName:
            typeof fileName === 'string' && fileName
              ? fileName
              : screenshot && typeof screenshot === 'object'
                ? screenshot.fileName
                : undefined,
          targetMarket: rawTarget,
          bypassCache: Boolean(options && typeof options === 'object' ? options.bypassCache : false),
        });
        return res.status(out.httpStatus).json(out.body);
      }

      if (typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ ok: false, error: 'A non-empty "message" string is required.' });
      }

      const rawTargetMarket =
        targetMarket !== undefined
          ? targetMarket
          : options && typeof options === 'object'
            ? options.targetMarket
            : null;
      const normalizedTargetMarket = normalizeTargetMarketInput(rawTargetMarket);

      const resolvedActiveFixtures = Array.isArray(activeFixtures)
        ? activeFixtures
        : Array.isArray(options?.activeFixtures)
          ? options.activeFixtures
          : [];

      const brainResult = await runApexBrainChat({
        message,
        sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        history: Array.isArray(history) ? history : [],
        options: {
          ...(options && typeof options === 'object' ? options : {}),
          targetMarket: normalizedTargetMarket,
          activeFixtures: resolvedActiveFixtures,
        },
      });

      return res.json(brainResult);
    } catch (err) {
      const { httpStatus, rawMsg, userFacingError } = formatGeminiError(err);
      logger.error('POST /api/chat failed', rawMsg);
      return res.status(httpStatus).json({ ok: false, error: userFacingError });
    }
  });

  return router;
}

export default createChatRouter;
