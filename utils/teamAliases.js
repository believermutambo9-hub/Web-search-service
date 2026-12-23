/**
 * Reusable Canonical Team Name Normalizer & Alias Registry (`utils/teamAliases.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Single source of truth for team normalization, canonical display names,
 * SQLite parameterized matching clauses, and alias audit helpers across:
 *   - Screenshot Vision OCR extraction (`services/screenshotExtractor.js`)
 *   - Historical CSV/JSON/API ingestion (`services/historicalIngestor.js`)
 *   - 4-Check Deep Match Research (`services/twoStageBrain.js`)
 *   - Post-match archive settlement (`services/settlementService.js`)
 *   - Read-only Audit & Migration CLIs (`scripts/auditTeamAliases.js`, `scripts/normalizeHistoryTeams.js`)
 */

export const TEAM_ALIASES = Object.freeze({
  // England (Premier League, Championship & EFL)
  'man utd': 'manchester united',
  mufc: 'manchester united',
  'man u': 'manchester united',
  'man united': 'manchester united',
  'manchester utd': 'manchester united',
  'man city': 'manchester city',
  mcfc: 'manchester city',
  'manchester c': 'manchester city',
  spurs: 'tottenham hotspur',
  tottenham: 'tottenham hotspur',
  wolves: 'wolverhampton wanderers',
  wolverhampton: 'wolverhampton wanderers',
  'nottm forest': 'nottingham forest',
  'nott m forest': 'nottingham forest',
  'nottingham f': 'nottingham forest',
  forest: 'nottingham forest',
  nottingham: 'nottingham forest',
  'sheff utd': 'sheffield united',
  'sheff united': 'sheffield united',
  'sheffield utd': 'sheffield united',
  'sheff wed': 'sheffield wednesday',
  'sheff weds': 'sheffield wednesday',
  'sheffield weds': 'sheffield wednesday',
  newcastle: 'newcastle united',
  nufc: 'newcastle united',
  brighton: 'brighton hove albion',
  bha: 'brighton hove albion',
  'brighton and hove albion': 'brighton hove albion',
  'west ham': 'west ham united',
  whu: 'west ham united',
  leeds: 'leeds united',
  hull: 'hull city',
  birmingham: 'birmingham city',
  cardiff: 'cardiff city',
  leicester: 'leicester city',
  coventry: 'coventry city',
  swansea: 'swansea city',
  stoke: 'stoke city',
  lincoln: 'lincoln city',
  oxford: 'oxford united',
  cambridge: 'cambridge united',
  york: 'york city',
  norwich: 'norwich city',
  ipswich: 'ipswich town',
  luton: 'luton town',
  huddersfield: 'huddersfield town',
  'west brom': 'west bromwich albion',
  wba: 'west bromwich albion',
  preston: 'preston north end',
  blackburn: 'blackburn rovers',
  plymouth: 'plymouth argyle',
  derby: 'derby county',
  qpr: 'queens park rangers',
  peterboro: 'peterborough united',
  peterborough: 'peterborough united',
  bolton: 'bolton wanderers',
  charlton: 'charlton athletic',
  wigan: 'wigan athletic',
  burton: 'burton albion',
  bradford: 'bradford city',
  exeter: 'exeter city',
  rotherham: 'rotherham united',
  doncaster: 'doncaster rovers',
  tranmere: 'tranmere rovers',
  wycombe: 'wycombe wanderers',
  mansfield: 'mansfield town',
  shrewsbury: 'shrewsbury town',
  northampton: 'northampton town',
  swindon: 'swindon town',
  cheltenham: 'cheltenham town',
  colchester: 'colchester united',
  carlisle: 'carlisle united',
  'bristol rvs': 'bristol rovers',
  'mk dons': 'milton keynes dons',
  stockport: 'stockport county',
  grimsby: 'grimsby town',
  harrogate: 'harrogate town',
  hartlepool: 'hartlepool united',
  oldham: 'oldham athletic',
  salford: 'salford city',
  scunthorpe: 'scunthorpe united',
  sutton: 'sutton united',
  crewe: 'crewe alexandra',
  accrington: 'accrington stanley',
  solihull: 'solihull moors',
  yeovil: 'yeovil town',
  southend: 'southend united',
  halifax: 'halifax town',
  hearts: 'heart of midlothian',

  // France (Ligue 1)
  psg: 'paris saint germain',
  'paris sg': 'paris saint germain',
  'paris st germain': 'paris saint germain',
  om: 'marseille',
  'olympique marseille': 'marseille',
  'olympique de marseille': 'marseille',
  ol: 'lyon',
  'olympique lyon': 'lyon',
  'olympique lyonnais': 'lyon',
  losc: 'lille',
  'losc lille': 'lille',
  'stade rennais': 'rennes',
  'aj auxerre': 'auxerre',

  // Spain (La Liga)
  atletico: 'atletico madrid',
  atleti: 'atletico madrid',
  atm: 'atletico madrid',
  'ath madrid': 'atletico madrid',
  'atletico de madrid': 'atletico madrid',
  barca: 'barcelona',
  fcb: 'barcelona',
  real: 'real madrid',
  athletic: 'athletic club',
  'ath bilbao': 'athletic club',
  'athletic bilbao': 'athletic club',
  'athletic club bilbao': 'athletic club',
  betis: 'real betis',
  celta: 'celta vigo',
  espanol: 'espanyol',
  sociedad: 'real sociedad',
  vallecano: 'rayo vallecano',
  alaves: 'deportivo alaves',

  // Italy (Serie A)
  inter: 'inter milan',
  internazionale: 'inter milan',
  'internazionale milano': 'inter milan',
  'inter milano': 'inter milan',
  milan: 'ac milan',
  juve: 'juventus',
  verona: 'hellas verona',
  'us lecce': 'lecce',
  'us sassuolo': 'sassuolo',
  'us cremonese': 'cremonese',
  'acf fiorentina': 'fiorentina',

  // Germany (Bundesliga)
  bayern: 'bayern munich',
  'bayern munchen': 'bayern munich',
  'bayern muenchen': 'bayern munich',
  dortmund: 'borussia dortmund',
  bvb: 'borussia dortmund',
  leverkusen: 'bayer leverkusen',
  'bayer 04 leverkusen': 'bayer leverkusen',
  'rb leipzig': 'leipzig',
  'rasenballsport leipzig': 'leipzig',
  'ein frankfurt': 'eintracht frankfurt',
  'm gladbach': 'borussia monchengladbach',
  monchengladbach: 'borussia monchengladbach',
  cologne: 'koln',
  '1 koln': 'koln',
  '1 union berlin': 'union berlin',
  hamburger: 'hamburg',
  'mainz 05': 'mainz',
  'fsv mainz 05': 'mainz',
  '1 fsv mainz 05': 'mainz',
  'schalke 04': 'schalke',
  'paderborn 07': 'paderborn',

  // Portugal
  'sporting cp': 'sporting lisbon',
  'sp lisbon': 'sporting lisbon',
  sporting: 'sporting lisbon',

  // Americas (Liga MX)
  america: 'america',
  'c america': 'america',
  chivas: 'guadalajara',
  'chivas guadalajara': 'guadalajara',
  guadalajara: 'guadalajara',
  tigres: 'tigres uanl',
  uanl: 'tigres uanl',
  'tigres de la uanl': 'tigres uanl',
  monterrey: 'monterrey',
  rayados: 'monterrey',
  'pumas unam': 'pumas unam',
  pumas: 'pumas unam',
  'cruz azul': 'cruz azul',

  // Asia (K League 1)
  jeonbuk: 'jeonbuk hyundai motors',
  'jeonbuk motors': 'jeonbuk hyundai motors',
  'jeonbuk hyundai': 'jeonbuk hyundai motors',
  ulsan: 'ulsan hd',
  'ulsan hyundai': 'ulsan hd',
  seoul: 'seoul',
  'fc seoul': 'seoul',
  pohang: 'pohang steelers',
  suwon: 'suwon',

  // Africa / Zambia
  zesco: 'zesco united',
  'zesco utd': 'zesco united',
  mamelodi: 'mamelodi sundowns',
  sundowns: 'mamelodi sundowns',
  muza: 'muza',
  'power dynamos': 'power dynamos',
  'red arrows': 'red arrows',
  'green buffaloes': 'green buffaloes',
  'kabwe warriors': 'kabwe warriors',

  // Common Bookmaker TLA Codes & Sportsbook Abbreviations
  ars: 'arsenal',
  che: 'chelsea',
  liv: 'liverpool',
  mun: 'manchester united',
  mci: 'manchester city',
  tot: 'tottenham hotspur',
  'tottenham h': 'tottenham hotspur',
  avl: 'aston villa',
  'a villa': 'aston villa',
  bou: 'bournemouth',
  'afc bournemouth': 'bournemouth',
  bre: 'brentford',
  cry: 'crystal palace',
  'c palace': 'crystal palace',
  eve: 'everton',
  ful: 'fulham',
  ips: 'ipswich town',
  lei: 'leicester city',
  new: 'newcastle united',
  nfo: 'nottingham forest',
  sou: 'southampton',
  'w ham': 'west ham united',
  wol: 'wolverhampton wanderers',
  rma: 'real madrid',
  'r madrid': 'real madrid',
  bar: 'barcelona',
  'atl madrid': 'atletico madrid',
  'atletico m': 'atletico madrid',
  sev: 'sevilla',
  val: 'valencia',
  vil: 'villarreal',
  rso: 'real sociedad',
  'real s': 'real sociedad',
  'r sociedad': 'real sociedad',
  juv: 'juventus',
  nap: 'napoli',
  rom: 'roma',
  laz: 'lazio',
  ata: 'atalanta',
  fio: 'fiorentina',
  bol: 'bologna',
  'ac m': 'ac milan',
  bay: 'bayern munich',
  'fc bayern': 'bayern munich',
  'b dortmund': 'borussia dortmund',
  'b leverkusen': 'bayer leverkusen',
  b04: 'bayer leverkusen',
  rbl: 'leipzig',
  sge: 'eintracht frankfurt',
  'e frankfurt': 'eintracht frankfurt',
  frankfurt: 'eintracht frankfurt',
  gladbach: 'borussia monchengladbach',
  bmg: 'borussia monchengladbach',
  wob: 'wolfsburg',
  scf: 'freiburg',
  asm: 'monaco',
  'as monaco': 'monaco',
  psv: 'psv eindhoven',
  aja: 'ajax',
  fey: 'feyenoord',
  's lisbon': 'sporting lisbon',
});

export const CANONICAL_DISPLAY_NAMES = Object.freeze({
  'manchester united': 'Manchester United',
  'manchester city': 'Manchester City',
  'tottenham hotspur': 'Tottenham Hotspur',
  'wolverhampton wanderers': 'Wolverhampton Wanderers',
  'nottingham forest': 'Nottingham Forest',
  'sheffield united': 'Sheffield United',
  'sheffield wednesday': 'Sheffield Wednesday',
  'newcastle united': 'Newcastle United',
  'brighton hove albion': 'Brighton & Hove Albion',
  'west ham united': 'West Ham United',
  arsenal: 'Arsenal',
  chelsea: 'Chelsea',
  liverpool: 'Liverpool',
  everton: 'Everton',
  fulham: 'Fulham',
  brentford: 'Brentford',
  bournemouth: 'Bournemouth',
  'aston villa': 'Aston Villa',
  'crystal palace': 'Crystal Palace',
  'leeds united': 'Leeds United',
  'hull city': 'Hull City',
  'birmingham city': 'Birmingham City',
  'cardiff city': 'Cardiff City',
  'leicester city': 'Leicester City',
  'coventry city': 'Coventry City',
  'swansea city': 'Swansea City',
  'stoke city': 'Stoke City',
  'oxford united': 'Oxford United',
  'norwich city': 'Norwich City',
  'ipswich town': 'Ipswich Town',
  'luton town': 'Luton Town',
  'huddersfield town': 'Huddersfield Town',
  'west bromwich albion': 'West Bromwich Albion',
  'preston north end': 'Preston North End',
  'blackburn rovers': 'Blackburn Rovers',
  'plymouth argyle': 'Plymouth Argyle',
  'derby county': 'Derby County',
  'queens park rangers': 'Queens Park Rangers',
  'peterborough united': 'Peterborough United',
  'bolton wanderers': 'Bolton Wanderers',
  'charlton athletic': 'Charlton Athletic',
  'wigan athletic': 'Wigan Athletic',

  // Europe
  'paris saint germain': 'Paris Saint-Germain',
  'atletico madrid': 'Atletico Madrid',
  'real madrid': 'Real Madrid',
  barcelona: 'FC Barcelona',
  'inter milan': 'Inter Milan',
  'ac milan': 'AC Milan',
  juventus: 'Juventus',
  napoli: 'Napoli',
  'bayern munich': 'Bayern Munich',
  'borussia dortmund': 'Borussia Dortmund',
  'bayer leverkusen': 'Bayer Leverkusen',
  leipzig: 'RB Leipzig',
  'eintracht frankfurt': 'Eintracht Frankfurt',
  'borussia monchengladbach': 'Borussia Monchengladbach',
  marseille: 'Marseille',
  lyon: 'Lyon',
  lille: 'Lille',
  'athletic club': 'Athletic Club',
  'real sociedad': 'Real Sociedad',
  'real betis': 'Real Betis',
  'celta vigo': 'Celta Vigo',
  'rayo vallecano': 'Rayo Vallecano',
  'deportivo alaves': 'Deportivo Alaves',
  'hellas verona': 'Hellas Verona',
  'sporting lisbon': 'Sporting CP',

  // Americas & Asia
  america: 'Club America',
  guadalajara: 'CD Guadalajara',
  'tigres uanl': 'Tigres UANL',
  monterrey: 'CF Monterrey',
  'pumas unam': 'Pumas UNAM',
  'cruz azul': 'Cruz Azul',
  'jeonbuk hyundai motors': 'Jeonbuk Hyundai Motors',
  'ulsan hd': 'Ulsan HD',
  seoul: 'FC Seoul',
  'pohang steelers': 'Pohang Steelers',

  // Africa / Zambia
  'zesco united': 'ZESCO United',
  'mamelodi sundowns': 'Mamelodi Sundowns',
  'power dynamos': 'Power Dynamos',
  'red arrows': 'Red Arrows',
  'green buffaloes': 'Green Buffaloes',
  'kabwe warriors': 'Kabwe Warriors',
  muza: 'FC MUZA',
});

// Preserve "ac milan" vs "milan" cleanly and support league-specific disambiguations (e.g. FCB)
const LEAGUE_HINT_ALIASES = Object.freeze({
  BL1: { fcb: 'bayern munich' },
  BUNDESLIGA: { fcb: 'bayern munich' },
  DE: { fcb: 'bayern munich' },
  D1: { fcb: 'bayern munich' },
  PD: { fcb: 'barcelona', athletic: 'athletic club' },
  LA_LIGA: { fcb: 'barcelona', athletic: 'athletic club' },
  SP1: { fcb: 'barcelona', athletic: 'athletic club' },
  MX: { america: 'america', guadalajara: 'guadalajara', monterrey: 'monterrey' },
  LIGA_MX: { america: 'america', guadalajara: 'guadalajara', monterrey: 'monterrey' },
  KR: { seoul: 'seoul', jeonbuk: 'jeonbuk hyundai motors', ulsan: 'ulsan hd' },
  K_LEAGUE_1: { seoul: 'seoul', jeonbuk: 'jeonbuk hyundai motors', ulsan: 'ulsan hd' },
});

const NORM_KEY_CACHE = new Map();
const MAX_NORM_KEY_CACHE = 25000;

function normalizeLeagueHintTag(leagueHint) {
  const raw = String(leagueHint || '').trim().toUpperCase();
  if (!raw) return '';
  if (/\b(BL1|BUNDESLIGA)\b/.test(raw) || raw === 'DE' || raw === 'D1') return 'BL1';
  if (/\b(PD|LALIGA|LA LIGA|PRIMERA DIVISION)\b/.test(raw) || raw === 'SP1') return 'PD';
  if (/\b(MX|LIGA MX|LIGA BBVA MX|262)\b/.test(raw)) return 'LIGA_MX';
  if (/\b(KR|K LEAGUE|K-LEAGUE|292)\b/.test(raw)) return 'K_LEAGUE_1';
  return raw.replace(/[^A-Z0-9]+/g, '_');
}

function rawStripBasic(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\butd\b/g, 'united')
    .replace(/\bst\.?\b/g, 'saint')
    .replace(/\bunder[-\s]*(21|23|19|18|17)\b/g, 'u$1')
    .replace(/\bu[-\s]+(21|23|19|18|17)\b/g, 'u$1')
    .replace(/\breserve\b/g, 'reserves')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes any team name or bookmaker abbreviation into a canonical lowercase lookup key.
 * Strips diacritics, punctuation, and generic club affixes cleanly while preserving
 * key identity prefixes like `ac milan`.
 */
export function normalizeTeamKey(name, leagueHint = null) {
  const raw = String(name || '');
  if (!raw.trim()) return '';
  const hintTag = normalizeLeagueHintTag(leagueHint);
  const cacheKey = hintTag ? `${hintTag}::${raw}` : raw;
  const cached = NORM_KEY_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const basic = rawStripBasic(raw);
  const hintMap = hintTag ? LEAGUE_HINT_ALIASES[hintTag] : null;

  let cleaned = '';
  if (basic && hintMap && hintMap[basic]) {
    cleaned = hintMap[basic];
  } else if (basic === 'ac milan') {
    cleaned = 'ac milan';
  } else {
    const stripped = basic
      .replace(/\b(fc|cf|sc|ac|afc|ssc|bk|fk|nk|ud|rc|rcd|ca|cd|vfb|vfl|tsg|sv|as|ss|og|club|de)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (hintMap && stripped && hintMap[stripped]) {
      cleaned = hintMap[stripped];
    } else if (basic && TEAM_ALIASES[basic]) {
      cleaned = TEAM_ALIASES[basic];
    } else if (stripped && TEAM_ALIASES[stripped]) {
      cleaned = TEAM_ALIASES[stripped];
    } else {
      cleaned = stripped || basic;
    }
  }

  if (NORM_KEY_CACHE.size >= MAX_NORM_KEY_CACHE) {
    NORM_KEY_CACHE.clear();
  }
  NORM_KEY_CACHE.set(cacheKey, cleaned);
  return cleaned;
}

/**
 * Resolves any raw bookmaker/CSV/API team string into a structured canonical result:
 * `{ raw, canonical, lookupKey, matchedByAlias, leagueHint }`.
 */
export function resolveCanonicalTeamName(rawName, leagueHint = null) {
  const raw = String(rawName || '').trim();
  const normalizedHint = leagueHint ? String(leagueHint).trim() : null;
  if (!raw) {
    return {
      raw: '',
      canonical: '',
      lookupKey: '',
      matchedByAlias: false,
      leagueHint: normalizedHint,
    };
  }

  const lookupKey = normalizeTeamKey(raw, normalizedHint);
  const canonicalDisplay = lookupKey ? CANONICAL_DISPLAY_NAMES[lookupKey] : undefined;
  const canonical = canonicalDisplay || raw;

  const rawLower = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  const canonicalLower = canonical.toLowerCase().replace(/\s+/g, ' ').trim();
  const basic = rawStripBasic(raw);

  const matchedByAlias = Boolean(
    canonicalDisplay &&
      (rawLower !== canonicalLower ||
        Boolean(TEAM_ALIASES[basic]) ||
        Boolean(TEAM_ALIASES[lookupKey] && rawLower !== canonicalLower)),
  );

  return {
    raw,
    canonical,
    lookupKey,
    matchedByAlias,
    leagueHint: normalizedHint,
  };
}

// Precompute reverse lookup map: lookupKey -> array of lowercase variants (raw keys + canonical name)
const LOOKUP_KEY_VARIANTS = (() => {
  const map = new Map();
  const add = (key, variant) => {
    if (!key || !variant) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(String(variant).toLowerCase().trim());
  };

  for (const [aliasRaw, targetKey] of Object.entries(TEAM_ALIASES)) {
    add(targetKey, aliasRaw);
    add(targetKey, targetKey);
  }
  for (const [key, display] of Object.entries(CANONICAL_DISPLAY_NAMES)) {
    add(key, key);
    add(key, display);
    add(key, display.toLowerCase().replace(/-/g, ' '));
  }
  return map;
})();

/**
 * Generates a parameterized SQLite `WHERE` clause matching a team column across:
 *   1. Exact raw trimmed value (case-insensitive)
 *   2. Canonical display name (case-insensitive)
 *   3. All known alias & hyphen/punctuation-normalized variants for the same `lookupKey`
 *
 * Returns `{ clause, params, raw, canonical, lookupKey }`.
 */
export function buildTeamMatchClause(columnExpr, rawName, leagueHint = null) {
  const col = String(columnExpr || '').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(col)) {
    throw new Error(`Unsafe SQL column expression passed to buildTeamMatchClause: "${col}"`);
  }

  const resolved = resolveCanonicalTeamName(rawName, leagueHint);
  if (!resolved.raw) {
    return {
      clause: '1 = 0',
      params: [],
      ...resolved,
    };
  }

  const variants = new Set();
  const pushVariant = (val) => {
    const clean = String(val || '').toLowerCase().trim();
    if (!clean) return;
    variants.add(clean);
    variants.add(clean.replace(/[-.']/g, ' ').replace(/\s+/g, ' ').trim());
  };

  pushVariant(resolved.raw);
  pushVariant(resolved.canonical);
  pushVariant(resolved.lookupKey);

  const known = LOOKUP_KEY_VARIANTS.get(resolved.lookupKey);
  if (known) {
    for (const v of known) pushVariant(v);
  }

  const params = [...variants];
  const placeholders = params.map(() => '?').join(', ');
  const normalizedColSql = `LOWER(TRIM(REPLACE(REPLACE(REPLACE(${col}, '-', ' '), '.', ' '), '''', ' ')))`;

  return {
    clause: `(LOWER(TRIM(${col})) IN (${placeholders}) OR ${normalizedColSql} IN (${placeholders}))`,
    params: [...params, ...params],
    ...resolved,
  };
}

/**
 * Heuristic detector for bookmaker/CSV strings that look like unmapped abbreviations
 * or truncated club names (e.g. "Nottm Forest", "St. Pauli", "Alaves CF", "Utd", "MK", "QPR").
 */
export function isSuspiciousAliasCandidate(rawName) {
  const clean = String(rawName || '').trim();
  if (!clean) return false;
  if (clean.length <= 4) return true;
  if (/\.\s*$/.test(clean) || /\b(st|utd|nottm|sheff|ath|man|bor|real|sp)\./i.test(clean)) {
    return true;
  }
  if (/\b(utd|man u|ath|rvs|wed|weds|peterboro)\b/i.test(clean)) {
    return true;
  }
  if (/^[A-Z0-9]{2,5}$/.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Damerau/Levenshtein edit distance helper for near-duplicate typo detection.
 */
export function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) prev[j] = j;

  for (let i = 1; i <= s.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j += 1) prev[j] = curr[j];
  }
  return prev[t.length];
}

export default {
  TEAM_ALIASES,
  CANONICAL_DISPLAY_NAMES,
  normalizeTeamKey,
  resolveCanonicalTeamName,
  buildTeamMatchClause,
  isSuspiciousAliasCandidate,
  levenshteinDistance,
};
