import type { Pool } from 'pg';
import type {
  BookmakerAdapter,
  BookmakerLegResolution,
  CanonicalMarketKey,
  UniversalSlipLeg,
} from '../src/lib/universalBooking.ts';

interface MarketCodeSpec {
  nativeMarketId: string;
  outcomes: Record<string, string>;
}

const BOOKMAKER_MARKET_SPECS: Record<'sportybet' | 'betway' | '1xbet', Partial<Record<CanonicalMarketKey, MarketCodeSpec>>> = {
  sportybet: {
    '1X2': { nativeMarketId: 'sr:market:1', outcomes: { HOME: '1', DRAW: '2', AWAY: '3' } },
    DOUBLE_CHANCE: { nativeMarketId: 'sr:market:10', outcomes: { '1X': '9', '12': '10', X2: '11' } },
    BTTS: { nativeMarketId: 'sr:market:29', outcomes: { YES: '74', NO: '76' } },
    'OU_0.5': { nativeMarketId: 'sr:market:18:0.5', outcomes: { OVER: '12', UNDER: '13' } },
    'OU_1.5': { nativeMarketId: 'sr:market:18:1.5', outcomes: { OVER: '12', UNDER: '13' } },
    'OU_2.5': { nativeMarketId: 'sr:market:18:2.5', outcomes: { OVER: '12', UNDER: '13' } },
    'OU_3.5': { nativeMarketId: 'sr:market:18:3.5', outcomes: { OVER: '12', UNDER: '13' } },
    DNB: { nativeMarketId: 'sr:market:11', outcomes: { HOME: '4', AWAY: '5' } },
    HT_FT: { nativeMarketId: 'sr:market:47', outcomes: {} },
  },
  betway: {
    '1X2': { nativeMarketId: 'win-draw-win', outcomes: { HOME: 'home', DRAW: 'draw', AWAY: 'away' } },
    DOUBLE_CHANCE: { nativeMarketId: 'double-chance', outcomes: { '1X': 'home-draw', '12': 'home-away', X2: 'draw-away' } },
    BTTS: { nativeMarketId: 'both-teams-to-score', outcomes: { YES: 'yes', NO: 'no' } },
    'OU_0.5': { nativeMarketId: 'over-under-0.5', outcomes: { OVER: 'over', UNDER: 'under' } },
    'OU_1.5': { nativeMarketId: 'over-under-1.5', outcomes: { OVER: 'over', UNDER: 'under' } },
    'OU_2.5': { nativeMarketId: 'over-under-2.5', outcomes: { OVER: 'over', UNDER: 'under' } },
    'OU_3.5': { nativeMarketId: 'over-under-3.5', outcomes: { OVER: 'over', UNDER: 'under' } },
    DNB: { nativeMarketId: 'draw-no-bet', outcomes: { HOME: 'home', AWAY: 'away' } },
    HT_FT: { nativeMarketId: 'half-time-full-time', outcomes: {} },
  },
  '1xbet': {
    '1X2': { nativeMarketId: 'group_1', outcomes: { HOME: 'T1', DRAW: 'T2', AWAY: 'T3' } },
    DOUBLE_CHANCE: { nativeMarketId: 'group_8', outcomes: { '1X': 'T4', '12': 'T5', X2: 'T6' } },
    BTTS: { nativeMarketId: 'group_19', outcomes: { YES: 'T180', NO: 'T181' } },
    'OU_0.5': { nativeMarketId: 'group_17:0.5', outcomes: { OVER: 'T9', UNDER: 'T10' } },
    'OU_1.5': { nativeMarketId: 'group_17:1.5', outcomes: { OVER: 'T9', UNDER: 'T10' } },
    'OU_2.5': { nativeMarketId: 'group_17:2.5', outcomes: { OVER: 'T9', UNDER: 'T10' } },
    'OU_3.5': { nativeMarketId: 'group_17:3.5', outcomes: { OVER: 'T9', UNDER: 'T10' } },
    DNB: { nativeMarketId: 'group_2:0', outcomes: { HOME: 'T7', AWAY: 'T8' } },
    HT_FT: { nativeMarketId: 'group_31', outcomes: {} },
  },
};

function createApex90Adapter(dbPool: Pool): BookmakerAdapter {
  return {
    bookmakerId: 'apex90',
    async resolveLeg(leg: UniversalSlipLeg): Promise<BookmakerLegResolution> {
      const kickoffMs = new Date(leg.kickoffUtc).getTime();
      let matchId = leg.canonicalMatchId || `${leg.homeTeam.toLowerCase()}-vs-${leg.awayTeam.toLowerCase()}`;
      let status: BookmakerLegResolution['status'] =
        Number.isFinite(kickoffMs) && kickoffMs <= Date.now() ? 'LOCKED' : 'OPEN';

      // Best-effort real lookup against canonical PostgreSQL matches archive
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
          matchId = String(res.rows[0].match_id);
          const dbStatus = String(res.rows[0].status || '').toUpperCase();
          if (['FINISHED', 'FT', 'AET', 'PEN', 'CANCELLED', 'POSTPONED', 'ABANDONED'].includes(dbStatus)) {
            status = 'LOCKED';
          } else if (['LIVE', 'IN_PLAY', '1H', 'HT', '2H'].includes(dbStatus)) {
            status = 'SUSPENDED';
          } else {
            status = 'OPEN';
          }
        }
      } catch {
        // Archive match lookup is best-effort; retain canonical reference ID & kickoff status
      }

      return {
        found: true,
        nativeMatchId: matchId,
        nativeMarketId: leg.marketKey,
        nativeOutcomeId: leg.selectionKey,
        liveOdds: leg.referenceOdds,
        status,
      };
    },
    async exportNativeCode(): Promise<string | null> {
      // Apex 90 stores the universal code directly without spawning duplicate native rows on read.
      return null;
    },
  };
}

/**
 * Structural mapping adapter for external bookmakers.
 * Maps canonical markets/selections to each bookmaker's standard identifiers.
 * Because no live third-party bookmaker odds/booking-share API credentials are configured,
 * external legs report status "UNSUPPORTED" with no fabricated live odds or fake share codes.
 */
function createMappedExternalAdapter(bookmakerId: 'sportybet' | 'betway' | '1xbet'): BookmakerAdapter {
  const specs = BOOKMAKER_MARKET_SPECS[bookmakerId];
  return {
    bookmakerId,
    async resolveLeg(leg: UniversalSlipLeg): Promise<BookmakerLegResolution> {
      const marketSpec = specs[leg.marketKey];
      if (!marketSpec) {
        return {
          found: false,
          status: 'UNSUPPORTED',
        };
      }
      const outcomeId = marketSpec.outcomes[leg.selectionKey.toUpperCase()] || leg.selectionKey;
      return {
        found: true,
        nativeMatchId: leg.canonicalMatchId,
        nativeMarketId: marketSpec.nativeMarketId,
        nativeOutcomeId: outcomeId,
        status: 'UNSUPPORTED',
      };
    },
    async exportNativeCode(): Promise<string | null> {
      // Live native share-code export requires an authorized bookmaker partner API.
      return null;
    },
  };
}

export function createBookmakerAdapters(dbPool: Pool): Map<string, BookmakerAdapter> {
  const map = new Map<string, BookmakerAdapter>();
  const list: BookmakerAdapter[] = [
    createApex90Adapter(dbPool),
    createMappedExternalAdapter('sportybet'),
    createMappedExternalAdapter('betway'),
    createMappedExternalAdapter('1xbet'),
  ];
  for (const adapter of list) {
    map.set(adapter.bookmakerId, adapter);
  }
  return map;
}
