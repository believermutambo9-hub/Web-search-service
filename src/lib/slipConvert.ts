import type { StagedZmwLeg } from '../types/chat';

export type DrawerLiveStatus = 'OPEN' | 'LIVE' | 'SUSPENDED' | 'FT';

export interface DrawerSlipLeg {
  id: string;
  canonicalMatchId?: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  marketKey: string;
  marketLabel: string;
  selectionKey: string;
  selectionLabel: string;
  line?: number;
  odds: number;
  certaintyScore?: number;
  status: DrawerLiveStatus;
}

export function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return Promise.resolve(false);
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => execCommandCopyFallback(text));
  }
  return Promise.resolve(execCommandCopyFallback(text));
}

function execCommandCopyFallback(text: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

export function inferCanonicalMarketKeyClient(rawMarket: string): string {
  const m = String(rawMarket || '').toUpperCase();
  if (m.includes('DOUBLE CHANCE') || m === 'DC' || m.includes('1X') || m.includes('X2') || m.includes('12')) {
    return 'DOUBLE_CHANCE';
  }
  if (m.includes('BTTS') || m.includes('BOTH TEAMS')) return 'BTTS';
  if (m.includes('0.5')) return 'OU_0.5';
  if (m.includes('1.5')) return 'OU_1.5';
  if (m.includes('2.5')) return 'OU_2.5';
  if (m.includes('3.5')) return 'OU_3.5';
  if (m.includes('DNB') || m.includes('DRAW NO BET')) return 'DNB';
  if (m.includes('HT/FT') || m.includes('HT_FT') || m.includes('HALF TIME / FULL TIME')) return 'HT_FT';
  return '1X2';
}

export function inferCanonicalSelectionKeyClient(rawSelection: string, homeTeam?: string, awayTeam?: string): string {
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

export function formatCanonicalMarketLabel(marketKey: string): string {
  switch (marketKey) {
    case '1X2': return '1X2';
    case 'DOUBLE_CHANCE': return 'Double Chance';
    case 'BTTS': return 'BTTS';
    case 'OU_0.5': return 'O/U 0.5';
    case 'OU_1.5': return 'O/U 1.5';
    case 'OU_2.5': return 'O/U 2.5';
    case 'OU_3.5': return 'O/U 3.5';
    case 'DNB': return 'Draw No Bet';
    case 'HT_FT': return 'HT/FT';
    default: return marketKey;
  }
}

export function formatCanonicalSelectionLabel(selectionKey: string): string {
  switch (String(selectionKey || '').toUpperCase()) {
    case 'HOME': return 'Home';
    case 'AWAY': return 'Away';
    case 'DRAW': return 'Draw';
    case 'OVER': return 'Over';
    case 'UNDER': return 'Under';
    case 'YES': return 'Yes';
    case 'NO': return 'No';
    default: return selectionKey;
  }
}

export function formatLocalKickoff(isoUtc: string): string {
  const dt = new Date(isoUtc);
  if (Number.isNaN(dt.getTime())) return isoUtc || 'TBD';
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

export function inferLegStatusFromKickoff(kickoffUtc: string): DrawerLiveStatus {
  const ms = new Date(kickoffUtc).getTime();
  if (!Number.isFinite(ms)) return 'OPEN';
  const elapsedMin = (Date.now() - ms) / 60_000;
  if (elapsedMin >= 130) return 'FT';
  if (elapsedMin >= 0) return 'LIVE';
  return 'OPEN';
}

export function extractLineFromMarket(marketKey: string): number | undefined {
  const match = /^OU_(\d+(?:\.\d+)?)$/.exec(marketKey);
  return match ? Number(match[1]) : undefined;
}

export function stagedLegToDrawerLeg(leg: StagedZmwLeg, liveStatus?: DrawerLiveStatus): DrawerSlipLeg {
  const parsedDate = new Date(leg.matchDateCat);
  const kickoffUtc = Number.isNaN(parsedDate.getTime())
    ? new Date(Date.now() + 6 * 3600_000).toISOString()
    : parsedDate.toISOString();
  const marketKey = inferCanonicalMarketKeyClient(leg.market);
  const selectionKey = inferCanonicalSelectionKeyClient(leg.selection, leg.homeTeam, leg.awayTeam);
  return {
    id: leg.id,
    homeTeam: leg.homeTeam,
    awayTeam: leg.awayTeam,
    competition: leg.competition || 'Football',
    kickoffUtc,
    marketKey,
    marketLabel: leg.market || formatCanonicalMarketLabel(marketKey),
    selectionKey,
    selectionLabel: leg.selection || formatCanonicalSelectionLabel(selectionKey),
    line: extractLineFromMarket(marketKey),
    odds: Number(Math.max(1.01, Number(leg.odds) || 1.25).toFixed(4)),
    certaintyScore: leg.certaintyScore,
    status: liveStatus ?? inferLegStatusFromKickoff(kickoffUtc),
  };
}

export function computeDrawerMetrics(legs: DrawerSlipLeg[], stakeInput: number) {
  const count = legs.length;
  const slipType: 'SINGLE' | 'MULTIPLE' = count === 1 ? 'SINGLE' : 'MULTIPLE';
  const combinedOdds =
    count === 0
      ? 0
      : Number(
          Math.min(
            legs.reduce((acc, l) => acc * Math.max(1.01, l.odds), 1),
            99999999.9999
          ).toFixed(4)
        );
  const stake = Number.isFinite(stakeInput) && stakeInput > 0 ? stakeInput : 0;
  const potentialReturn = Number((stake * combinedOdds).toFixed(2));
  return { count, slipType, combinedOdds, stake, potentialReturn };
}

export function formatWhatsAppSlipText(
  legs: DrawerSlipLeg[],
  opts: {
    code?: string | null;
    stake?: number;
    combinedOdds: number;
    potentialReturn: number;
    slipType: 'SINGLE' | 'MULTIPLE';
    coverageStatus?: 'FULL' | 'PARTIAL' | 'EMPTY';
    requestedLegs?: number;
    currencySymbol?: string;
    tiers?: Array<'STRICT' | 'FALLBACK' | 'BASELINE' | undefined>;
  }
): string {
  const currency = opts.currencySymbol ?? 'ZMW ';
  const coveragePart =
    opts.coverageStatus && opts.requestedLegs
      ? `${opts.coverageStatus} ${legs.length}/${opts.requestedLegs}`
      : `${opts.slipType === 'SINGLE' ? 'SINGLE' : 'MULTIPLE'} ${legs.length} ${legs.length === 1 ? 'leg' : 'legs'}`;
  const header = opts.code
    ? `APEX 90 (${opts.code}) — ${coveragePart}`
    : `APEX 90 — ${coveragePart}`;

  const lines = legs.map((leg, i) => {
    const tier = opts.tiers?.[i];
    const tag = tier && tier !== 'STRICT' ? ` [${tier}]` : '';
    return `${i + 1}. ${leg.homeTeam} vs ${leg.awayTeam} | ${leg.marketLabel}: ${leg.selectionLabel} @ ${Number(leg.odds).toFixed(2)}${tag}`;
  });

  return [
    header,
    ...lines,
    `Combined Odds: ${opts.combinedOdds.toFixed(2)}`,
    opts.stake && opts.stake > 0
      ? `Stake: ${currency}${opts.stake.toFixed(2)} | Est. Return: ${currency}${opts.potentialReturn.toFixed(2)}`
      : null,
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildSwapCandidateKey(homeTeam: string, awayTeam: string): string {
  return `${homeTeam.trim().toLowerCase()}__${awayTeam.trim().toLowerCase()}`;
}
