export type CanonicalMarketKey =
  | '1X2'
  | 'DOUBLE_CHANCE'
  | 'BTTS'
  | 'OU_0.5'
  | 'OU_1.5'
  | 'OU_2.5'
  | 'OU_3.5'
  | 'DNB'
  | 'HT_FT';

export interface UniversalSlipLeg {
  canonicalMatchId?: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  marketKey: CanonicalMarketKey;
  selectionKey: string;
  line?: number;
  referenceOdds: number;
}

export interface BookmakerLegResolution {
  found: boolean;
  nativeMatchId?: string;
  nativeMarketId?: string;
  nativeOutcomeId?: string;
  liveOdds?: number;
  status: 'OPEN' | 'LOCKED' | 'SUSPENDED' | 'UNSUPPORTED';
}

export interface BookmakerAdapter {
  bookmakerId: string;
  resolveLeg(leg: UniversalSlipLeg): Promise<BookmakerLegResolution>;
  exportNativeCode?(resolvedLegs: unknown[]): Promise<string | null>;
}

export const CANONICAL_MARKET_KEYS: ReadonlySet<CanonicalMarketKey> = new Set<CanonicalMarketKey>([
  '1X2',
  'DOUBLE_CHANCE',
  'BTTS',
  'OU_0.5',
  'OU_1.5',
  'OU_2.5',
  'OU_3.5',
  'DNB',
  'HT_FT',
]);

export function inferCanonicalMarketKey(rawMarket: string): CanonicalMarketKey {
  const m = String(rawMarket || '').toUpperCase();
  if (m.includes('DOUBLE CHANCE') || m === 'DC' || m.includes('1X') || m.includes('X2') || m.includes('12')) {
    return 'DOUBLE_CHANCE';
  }
  if (m.includes('BTTS') || m.includes('BOTH TEAMS')) {
    return 'BTTS';
  }
  if (m.includes('0.5')) return 'OU_0.5';
  if (m.includes('1.5')) return 'OU_1.5';
  if (m.includes('2.5')) return 'OU_2.5';
  if (m.includes('3.5')) return 'OU_3.5';
  if (m.includes('DNB') || m.includes('DRAW NO BET')) return 'DNB';
  if (m.includes('HT/FT') || m.includes('HT_FT') || m.includes('HALF TIME / FULL TIME')) return 'HT_FT';
  return '1X2';
}

export function inferSelectionKey(rawSelection: string, homeTeam?: string, awayTeam?: string): string {
  const s = String(rawSelection || '').trim().toUpperCase();
  if (s === '1' || s === 'HOME' || s.includes('HOME WIN')) return 'HOME';
  if (s === '2' || s === 'AWAY' || s.includes('AWAY WIN')) return 'AWAY';
  if (s === 'X' || s === 'DRAW') return 'DRAW';
  if (s.includes('OVER')) return 'OVER';
  if (s.includes('UNDER')) return 'UNDER';
  if (s === 'YES' || s.includes('BTTS YES')) return 'YES';
  if (s === 'NO' || s.includes('BTTS NO')) return 'NO';
  if (s.includes('1X')) return '1X';
  if (s.includes('X2')) return 'X2';
  if (s.includes('12')) return '12';
  if (homeTeam && s.includes(homeTeam.trim().toUpperCase())) return 'HOME';
  if (awayTeam && s.includes(awayTeam.trim().toUpperCase())) return 'AWAY';
  return s.slice(0, 32) || 'HOME';
}

export function validateUniversalLegs(
  raw: unknown
): { ok: true; legs: UniversalSlipLeg[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'At least one universal slip leg is required.' };
  }
  if (raw.length > 50) {
    return { ok: false, error: 'A universal booking code supports up to 50 legs.' };
  }

  const legs: UniversalSlipLeg[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Universal leg #${i + 1} must be an object.` };
    }
    const obj = item as Record<string, unknown>;
    const homeTeam = typeof obj.homeTeam === 'string' ? obj.homeTeam.trim() : '';
    const awayTeam = typeof obj.awayTeam === 'string' ? obj.awayTeam.trim() : '';
    const competition = typeof obj.competition === 'string' ? obj.competition.trim() : '';
    const kickoffUtcRaw = typeof obj.kickoffUtc === 'string' ? obj.kickoffUtc.trim() : '';
    const marketKeyRaw = typeof obj.marketKey === 'string' ? obj.marketKey.trim().toUpperCase() : '';
    const selectionKey = typeof obj.selectionKey === 'string' ? obj.selectionKey.trim().toUpperCase() : '';
    const referenceOdds = Number(obj.referenceOdds);
    const canonicalMatchId =
      typeof obj.canonicalMatchId === 'string' && obj.canonicalMatchId.trim()
        ? obj.canonicalMatchId.trim().slice(0, 160)
        : undefined;

    if (!homeTeam || !awayTeam || !competition || !selectionKey) {
      return {
        ok: false,
        error: `Universal leg #${i + 1} requires homeTeam, awayTeam, competition, and selectionKey.`,
      };
    }
    if (homeTeam.length > 120 || awayTeam.length > 120 || competition.length > 160 || selectionKey.length > 64) {
      return { ok: false, error: `Universal leg #${i + 1} field length exceeds limit.` };
    }
    if (!CANONICAL_MARKET_KEYS.has(marketKeyRaw as CanonicalMarketKey)) {
      return {
        ok: false,
        error: `Universal leg #${i + 1} has unsupported marketKey "${marketKeyRaw}".`,
      };
    }
    const kickoffDate = new Date(kickoffUtcRaw);
    if (!kickoffUtcRaw || Number.isNaN(kickoffDate.getTime())) {
      return { ok: false, error: `Universal leg #${i + 1} requires a valid ISO 8601 kickoffUtc.` };
    }
    if (!Number.isFinite(referenceOdds) || referenceOdds < 1.01 || referenceOdds > 10000) {
      return {
        ok: false,
        error: `Universal leg #${i + 1} referenceOdds must be between 1.01 and 10000.`,
      };
    }

    let line: number | undefined;
    if (obj.line !== undefined && obj.line !== null && obj.line !== '') {
      const parsedLine = Number(obj.line);
      if (!Number.isFinite(parsedLine) || parsedLine < 0 || parsedLine > 20) {
        return { ok: false, error: `Universal leg #${i + 1} line must be a valid number between 0 and 20.` };
      }
      line = Number(parsedLine.toFixed(2));
    }

    legs.push({
      ...(canonicalMatchId ? { canonicalMatchId } : {}),
      homeTeam,
      awayTeam,
      competition,
      kickoffUtc: kickoffDate.toISOString(),
      marketKey: marketKeyRaw as CanonicalMarketKey,
      selectionKey,
      ...(line !== undefined ? { line } : {}),
      referenceOdds: Number(referenceOdds.toFixed(4)),
    });
  }

  return { ok: true, legs };
}

export function computeBaselineOdds(legs: UniversalSlipLeg[]): number {
  const product = legs.reduce((acc, leg) => acc * leg.referenceOdds, 1);
  if (!Number.isFinite(product) || product < 1.01) return 1.01;
  return Number(Math.min(product, 99999999.9999).toFixed(4));
}
