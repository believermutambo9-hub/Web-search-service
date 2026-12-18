/**
 * Tracked Leagues Registry (`config/leagues.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Extensible single-source-of-truth registry of target football competitions
 * with football-data.org competition codes, API-Football league IDs,
 * football-data.co.uk `Div` CSV codes, and season conventions.
 *
 * Add new leagues later by appending one entry to TRACKED_LEAGUES.
 */

export const TRACKED_LEAGUES = Object.freeze([
  {
    leagueKey: 'PL',
    leagueName: 'English Premier League',
    country: 'England',
    footballDataCode: 'PL',
    apiFootballId: 39,
    csvDivCodes: ['E0', 'PL', 'EPL'],
    aliases: ['premier league', 'english premier league', 'epl', 'england premier league'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'ELC',
    leagueName: 'English Championship',
    country: 'England',
    footballDataCode: 'ELC',
    apiFootballId: 40,
    csvDivCodes: ['E1', 'ELC', 'CHAMP'],
    aliases: ['championship', 'english championship', 'efl championship'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'PD',
    leagueName: 'Spanish La Liga',
    country: 'Spain',
    footballDataCode: 'PD',
    apiFootballId: 140,
    csvDivCodes: ['SP1', 'PD', 'LL', 'LALIGA'],
    aliases: ['la liga', 'laliga', 'spanish la liga', 'primera division'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'SA',
    leagueName: 'Italian Serie A',
    country: 'Italy',
    footballDataCode: 'SA',
    apiFootballId: 135,
    csvDivCodes: ['I1', 'SA', 'SERIEA'],
    aliases: ['serie a', 'italian serie a', 'italy serie a'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'BL1',
    leagueName: 'German Bundesliga',
    country: 'Germany',
    footballDataCode: 'BL1',
    apiFootballId: 78,
    csvDivCodes: ['D1', 'BL1', 'BUNDESLIGA'],
    aliases: ['bundesliga', 'german bundesliga', '1. bundesliga'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'FL1',
    leagueName: 'French Ligue 1',
    country: 'France',
    footballDataCode: 'FL1',
    apiFootballId: 61,
    csvDivCodes: ['F1', 'FL1', 'LIGUE1'],
    aliases: ['ligue 1', 'french ligue 1', 'france ligue 1'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: 2025,
    seasonFormat: 'split_europe',
  },
  {
    leagueKey: 'MX1',
    leagueName: 'Mexican Liga BBVA MX',
    country: 'Mexico',
    footballDataCode: null,
    apiFootballId: 262,
    csvDivCodes: ['MEX', 'MX1', 'LIGAMX'],
    aliases: ['liga mx', 'liga bbva mx', 'mexican liga bbva mx', 'mexico liga mx'],
    currentSeason: '2026',
    apiFootballSeason: 2025,
    footballDataSeason: null,
    seasonFormat: 'calendar_or_clausura',
  },
  {
    leagueKey: 'KR1',
    leagueName: 'South Korean K League 1',
    country: 'South Korea',
    footballDataCode: null,
    apiFootballId: 292,
    csvDivCodes: ['KOR', 'KR1', 'KL1', 'KLEAGUE1'],
    aliases: ['k league 1', 'k-league 1', 'k league', 'south korean k league 1', 'korea k league 1'],
    currentSeason: '2026',
    apiFootballSeason: 2026,
    footballDataSeason: null,
    seasonFormat: 'calendar',
  },
]);

export function getTrackedLeagues() {
  return [...TRACKED_LEAGUES];
}

export function getLeagueByKey(leagueKey) {
  const clean = String(leagueKey || '').trim().toUpperCase();
  if (!clean) return null;
  return (
    TRACKED_LEAGUES.find(
      (l) =>
        l.leagueKey === clean ||
        l.footballDataCode === clean ||
        l.csvDivCodes.includes(clean) ||
        String(l.apiFootballId) === clean,
    ) || null
  );
}

/**
 * Resolves any league code, CSV Div (`E0`, `MEX`, `KOR`), API-Football ID, or
 * competition name into a tracked league entry (or returns null if unknown).
 */
export function resolveLeagueFromInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();

  const direct = getLeagueByKey(upper);
  if (direct) return direct;

  const lower = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const league of TRACKED_LEAGUES) {
    if (league.leagueName.toLowerCase() === lower) return league;
    if (league.aliases.some((alias) => lower === alias || lower.includes(alias))) {
      return league;
    }
  }
  return null;
}

/**
 * Resolves normalized `{ leagueKey, leagueName }` for storage, supporting both
 * tracked registry entries and arbitrary custom leagues cleanly.
 */
export function resolveLeagueIdentity(rawLeague, fallbackName = 'Custom League') {
  const found = resolveLeagueFromInput(rawLeague);
  if (found) {
    return {
      leagueKey: found.leagueKey,
      leagueName: found.leagueName,
      tracked: true,
    };
  }

  const rawText = String(rawLeague || '').trim();
  if (!rawText) {
    return {
      leagueKey: 'CUSTOM',
      leagueName: fallbackName,
      tracked: false,
    };
  }

  const slug = rawText
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);

  return {
    leagueKey: slug || 'CUSTOM',
    leagueName: rawText,
    tracked: false,
  };
}

/**
 * Resolves provider season year argument from CLI/UI season inputs like
 * `"2026"`, `"2025-26"`, `"2025/2026"`, `"2025"`.
 */
export function resolveProviderSeasonYear(leagueEntry, seasonInput) {
  const raw = String(seasonInput || '').trim();
  if (/^\d{4}$/.test(raw)) {
    const yr = Number(raw);
    if (leagueEntry?.seasonFormat === 'calendar') return yr;
    // For split European seasons like 2025-26, users often pass --season=2026
    // meaning the ending year; football-data & API-Football index by starting year (2025).
    const nowYear = new Date().getUTCFullYear();
    const nowMonth = new Date().getUTCMonth() + 1;
    if (yr >= nowYear && nowMonth <= 7) {
      return yr - 1;
    }
    return yr;
  }
  const splitMatch = raw.match(/^(\d{4})[-/](\d{2,4})$/);
  if (splitMatch) {
    return Number(splitMatch[1]);
  }
  return leagueEntry?.apiFootballSeason || 2025;
}
