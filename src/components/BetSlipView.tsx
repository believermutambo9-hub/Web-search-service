import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Globe,
  Hash,
  Info,
  Layers,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  Upload,
  Wallet,
} from 'lucide-react';
import type {
  BetSlipLeg,
  BetSlipResponse,
  CatalogMarketItem,
  ResultsSummaryResponse,
  StagedZmwLeg,
  TrackedSlipGroup,
} from '../types/chat';
import { copyTextWithFallback } from '../lib/slipConvert';
import { formatZambiaDateTimeCAT } from '../utils/zambiaTime';
import { MarketCatalogBrowser } from './MarketCatalogBrowser';
import { MatchFeedGrid, type MatchFeedItem } from './MatchFeedGrid';
import { AnimatedSlipText } from './AnimatedSlipText';
import { ZmwBankrollTracker } from './ZmwBankrollTracker';

interface BetSlipViewProps {
  onInspectMatch?: (homeTeam: string, awayTeam: string, competition?: string) => void;
  onOpenLive?: () => void;
  initialTargetMarket?: string | null;
  stagedZmwLegs?: StagedZmwLeg[];
  onUpdateStagedZmwLegs?: (legs: StagedZmwLeg[]) => void;
  onClearStagedZmwLegs?: () => void;
  onSwapPoolChange?: (legs: BetSlipLeg[]) => void;
}

const MARKET_MODE_OPTIONS = [
  { value: 'safest_overall', label: 'Safest Overall' },
  { value: 'goals_only', label: 'Goals & BTTS (Quick)' },
  { value: 'double_chance_1x2', label: 'Double Chance & 1X2' },
  { value: 'corners_cards', label: 'Corners & Cards' },
  { value: 'match_result_dc', label: 'Cat 1: Result, 1UP/2UP & Double Chance (20)' },
  { value: 'goals_btts', label: 'Cat 2: Goals, O/U, BTTS & Clean Sheets (57)' },
  { value: 'halves_htft_cs', label: 'Cat 3: Halves, HT/FT & Correct Score (48)' },
  { value: 'corners_set_pieces', label: 'Cat 4: Corners, Goal Kicks & Throw-Ins (29)' },
  { value: 'shots_tackles_fouls', label: 'Cat 5: Shots, SOT, Tackles & Fouls (27)' },
  { value: 'cards_bookings', label: 'Cat 6: Cards, Bookings & Sending Offs (17)' },
  { value: 'player_props', label: 'Cat 7: Player Props (22)' },
  { value: 'teams_props', label: 'TEAMS_PROPS: All 27 Team Prop Markets (Strict Gate)' },
  { value: 'double_chance', label: 'Double Chance Only' },
  { value: '1x2', label: 'Match Winner (1X2)' },
  { value: 'halves', label: '1st Half Goals' },
  { value: 'handicap', label: 'Asian Handicap' },
];

const MIN_HIT_RATE_OPTIONS = [
  { value: 0, label: 'All Odds (No Min)' },
  { value: 60, label: 'Min 60%' },
  { value: 70, label: 'Min 70%' },
  { value: 75, label: 'Min 75%' },
  { value: 80, label: 'Min 80%' },
  { value: 85, label: 'Min 85%' },
];

const GATE_MODE_OPTIONS = [
  { value: 'strict_fallback', label: 'STRICT + Fallback' },
  { value: 'strict_only', label: 'STRICT Only' },
  { value: 'relaxed', label: 'RELAXED (65% / 6w)' },
] as const;

type GateModeOption = (typeof GATE_MODE_OPTIONS)[number]['value'];

const WINDOW_HOURS_OPTIONS = [
  { value: 24, label: '24h Window' },
  { value: 48, label: '48h Window' },
  { value: 72, label: '72h Window' },
  { value: 120, label: '120h Window' },
  { value: 168, label: '7d Window (168h)' },
];

const SLIP_SIZE_PRESETS = [3, 5, 8, 10, 15];

function formatKickoffCompact(utcStr: string): string {
  return formatZambiaDateTimeCAT(utcStr);
}

function resolveGateParams(option: GateModeOption): {
  gateMode: 'STRICT' | 'RELAXED';
  allowRelaxedFallback: boolean;
} {
  if (option === 'relaxed') {
    return { gateMode: 'RELAXED', allowRelaxedFallback: true };
  }
  if (option === 'strict_only') {
    return { gateMode: 'STRICT', allowRelaxedFallback: false };
  }
  return { gateMode: 'STRICT', allowRelaxedFallback: true };
}

function buildCopyText(slip: BetSlipResponse): string {
  const windowStr = slip.dailyWindow?.date
    ? `${slip.dailyWindow.date} (00:00–23:59 CAT)`
    : `${slip.targetDate} (CAT)`;
  const coverageStr = slip.coverage_status ? ` · ${slip.coverage_status}` : '';
  const lines = [
    `${slip.brand} — ${slip.requestedSize}-Game High-Confidence Slip (${slip.slipId}) · ${windowStr}${coverageStr}`,
    `Qualified: ${slip.qualifiedCount}/${slip.requestedSize} | Avg Hit: ${slip.averageLegHitRate}% | Combined Prob: ${slip.combinedEmpiricalProbability}%`,
    '---',
    ...slip.legs.map(
      (leg) =>
        `${leg.legNumber}. ${leg.match} (${leg.competition} · ${leg.kickoffCat || formatZambiaDateTimeCAT(leg.kickoffUtc)}) — ${leg.selection} [${leg.market}] (${leg.empiricalHitRate}% | Certainty ${leg.certaintyScore}/100${leg.below_threshold ? ' · Below STRICT threshold' : ''})`,
    ),
  ];
  if (slip.auto_widen_notice) {
    lines.push('---', `Window Notice: ${slip.auto_widen_notice}`);
  }
  const reason = slip.shortfall_reason || slip.shortfallNote;
  if (reason) {
    lines.push('---', `Note: ${reason}`);
  }
  return lines.join('\n');
}

export function BetSlipView({
  onInspectMatch,
  onOpenLive,
  initialTargetMarket = null,
  stagedZmwLegs,
  onUpdateStagedZmwLegs,
  onClearStagedZmwLegs,
  onSwapPoolChange,
}: BetSlipViewProps) {
  const [localStagedLegs, setLocalStagedLegs] = useState<StagedZmwLeg[]>([]);
  const activeStagedLegs = stagedZmwLegs ?? localStagedLegs;
  const handleUpdateStaged = onUpdateStagedZmwLegs ?? setLocalStagedLegs;
  const handleClearStaged = onClearStagedZmwLegs ?? (() => setLocalStagedLegs([]));
  const [size, setSize] = useState<number>(5);
  const [marketMode, setMarketMode] = useState<string>('safest_overall');
  const normalizedInitialTarget =
    initialTargetMarket && !/^(auto|all|all_markets|none|default)$/i.test(initialTargetMarket.trim())
      ? initialTargetMarket.trim()
      : '';
  const [targetMarket, setTargetMarket] = useState<string>(normalizedInitialTarget);
  const [catalogOpen, setCatalogOpen] = useState<boolean>(false);
  const [minHitRate, setMinHitRate] = useState<number>(0);
  const [gateModeOption, setGateModeOption] = useState<GateModeOption>('strict_fallback');
  const [windowHours, setWindowHours] = useState<number>(24);
  const [includeAllTrackedLeagues, setIncludeAllTrackedLeagues] = useState<boolean>(true);
  const [slip, setSlip] = useState<BetSlipResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [trackedSlips, setTrackedSlips] = useState<TrackedSlipGroup[]>([]);
  const [legsViewMode, setLegsViewMode] = useState<'list' | 'grid'>('grid');
  const [resultsDate, setResultsDate] = useState<string>('');
  const [settlingSlips, setSettlingSlips] = useState<boolean>(false);

  // Shareable & Universal Booking Code state
  const [bookingCodeInput, setBookingCodeInput] = useState<string>('');
  const [targetBookmaker, setTargetBookmaker] = useState<string>('apex90');
  const [savedBookingCode, setSavedBookingCode] = useState<{
    code: string;
    combinedOdds: number;
    legsCount: number;
    slipType: string;
  } | null>(null);
  const [savedUniversalCode, setSavedUniversalCode] = useState<{
    code: string;
    baselineOdds: number;
    legsCount: number;
  } | null>(null);
  const [bookingSaving, setBookingSaving] = useState<boolean>(false);
  const [universalSaving, setUniversalSaving] = useState<boolean>(false);
  const [bookingLookupLoading, setBookingLookupLoading] = useState<boolean>(false);
  const [bookingMessage, setBookingMessage] = useState<string | null>(null);
  const [loadedBookingSlip, setLoadedBookingSlip] = useState<{
    code: string;
    combinedOdds: number;
    slipType: string;
    stakeAmount: number | null;
    accessCount: number;
    expiresAtUtc: string;
    legs: Array<{ matchId: string; marketId: string; outcomeId: string; odds: number }>;
  } | null>(null);
  const [loadedUniversalSlip, setLoadedUniversalSlip] = useState<{
    code: string;
    bookmaker: string;
    nativeCode: string | null;
    slipType: string;
    baselineOdds: number;
    liveMappedOdds: number | null;
    accessCount: number;
    expiresAtUtc: string;
    legs: Array<{
      canonical: {
        homeTeam: string;
        awayTeam: string;
        competition: string;
        marketKey: string;
        selectionKey: string;
        referenceOdds: number;
      };
      mapped: {
        found: boolean;
        nativeMatchId?: string;
        nativeMarketId?: string;
        nativeOutcomeId?: string;
        liveOdds?: number;
        status: string;
      };
    }>;
  } | null>(null);

  const mapMarketToCanonical = (market: string): string => {
    const m = String(market || '').toUpperCase();
    if (m.includes('DOUBLE CHANCE') || m === 'DC' || m.includes('1X') || m.includes('X2')) return 'DOUBLE_CHANCE';
    if (m.includes('BTTS') || m.includes('BOTH TEAMS')) return 'BTTS';
    if (m.includes('0.5')) return 'OU_0.5';
    if (m.includes('1.5')) return 'OU_1.5';
    if (m.includes('2.5')) return 'OU_2.5';
    if (m.includes('3.5')) return 'OU_3.5';
    if (m.includes('DNB') || m.includes('DRAW NO BET')) return 'DNB';
    if (m.includes('HT/FT') || m.includes('HT_FT')) return 'HT_FT';
    return '1X2';
  };

  const mapSelectionToCanonical = (selection: string): string => {
    const s = String(selection || '').trim().toUpperCase();
    if (s === '1' || s.includes('HOME WIN')) return 'HOME';
    if (s === '2' || s.includes('AWAY WIN')) return 'AWAY';
    if (s === 'X' || s === 'DRAW') return 'DRAW';
    if (s.includes('OVER')) return 'OVER';
    if (s.includes('UNDER')) return 'UNDER';
    if (s.includes('YES')) return 'YES';
    if (s.includes('NO')) return 'NO';
    if (s.includes('1X')) return '1X';
    if (s.includes('X2')) return 'X2';
    if (s.includes('12')) return '12';
    return s.slice(0, 32) || 'HOME';
  };

  const handleSaveBookingCode = async () => {
    if (!slip || slip.legs.length === 0 || bookingSaving) return;
    setBookingSaving(true);
    setBookingMessage(null);
    try {
      const legs = slip.legs.map((leg) => ({
        matchId: String(leg.matchId),
        marketId: String(leg.market),
        outcomeId: String(leg.selection),
        odds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(4)),
      }));
      const res = await fetch('/api/booking-codes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          legs,
          slipType: legs.length === 1 ? 'SINGLE' : 'MULTIPLE',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not generate booking code.');
      setSavedBookingCode({
        code: data.code,
        combinedOdds: data.combinedOdds,
        legsCount: data.legs.length,
        slipType: data.slipType,
      });
      setBookingCodeInput(data.code);
      setBookingMessage(`Saved ${data.slipType} code ${data.code} (${data.legs.length} legs · ${Number(data.combinedOdds).toFixed(2)}x · expires in 48h).`);
    } catch (e) {
      setBookingMessage(e instanceof Error ? e.message : 'Unable to save booking code.');
    } finally {
      setBookingSaving(false);
    }
  };

  const handleSaveUniversalCode = async () => {
    if (!slip || slip.legs.length === 0 || universalSaving) return;
    setUniversalSaving(true);
    setBookingMessage(null);
    try {
      const legs = slip.legs.map((leg) => ({
        canonicalMatchId: String(leg.matchId),
        homeTeam: leg.homeTeam,
        awayTeam: leg.awayTeam,
        competition: leg.competition,
        kickoffUtc: leg.kickoffUtc,
        marketKey: mapMarketToCanonical(leg.market),
        selectionKey: mapSelectionToCanonical(leg.selection),
        referenceOdds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(4)),
      }));
      const res = await fetch('/api/booking-codes/universal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          legs,
          slipType: legs.length === 1 ? 'SINGLE' : 'MULTIPLE',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save universal code.');
      setSavedUniversalCode({
        code: data.code,
        baselineOdds: data.baselineOdds,
        legsCount: data.legs.length,
      });
      setBookingCodeInput(data.code);
      setBookingMessage(`Saved universal code ${data.code} (${data.legs.length} canonical legs · ${Number(data.baselineOdds).toFixed(2)}x baseline).`);
    } catch (e) {
      setBookingMessage(e instanceof Error ? e.message : 'Unable to save universal booking code.');
    } finally {
      setUniversalSaving(false);
    }
  };

  // Native Bookmaker Share Code Export / Import state
  const [nativeBookmaker, setNativeBookmaker] = useState<'sportybet' | 'betway' | '1xbet'>('sportybet');
  const [nativeCodeInput, setNativeCodeInput] = useState<string>('');
  const [nativeBusy, setNativeBusy] = useState<boolean>(false);
  const [nativeCopied, setNativeCopied] = useState<boolean>(false);
  const [nativeResult, setNativeResult] = useState<{
    mode: 'export' | 'import';
    bookmakerId: string;
    universalCode: string;
    nativeCode: string | null;
    baselineOdds: number;
    shareText?: string;
    legsCount: number;
  } | null>(null);

  const buildCanonicalLegsPayload = () => {
    if (slip && slip.legs.length > 0) {
      return slip.legs.map((leg) => ({
        canonicalMatchId: String(leg.matchId),
        homeTeam: leg.homeTeam,
        awayTeam: leg.awayTeam,
        competition: leg.competition,
        kickoffUtc: leg.kickoffUtc,
        marketKey: mapMarketToCanonical(leg.market),
        selectionKey: mapSelectionToCanonical(leg.selection),
        referenceOdds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(4)),
      }));
    }
    return activeStagedLegs.map((leg) => {
      const dt = new Date(leg.matchDateCat);
      return {
        canonicalMatchId: leg.id,
        homeTeam: leg.homeTeam,
        awayTeam: leg.awayTeam,
        competition: leg.competition || 'Football',
        kickoffUtc: Number.isNaN(dt.getTime())
          ? new Date(Date.now() + 6 * 3600_000).toISOString()
          : dt.toISOString(),
        marketKey: mapMarketToCanonical(leg.market),
        selectionKey: mapSelectionToCanonical(leg.selection),
        referenceOdds: Number(Math.max(1.01, leg.odds || 1.25).toFixed(4)),
      };
    });
  };

  const handleExportNativeCode = async (bookmakerId: 'sportybet' | 'betway' | '1xbet') => {
    if (nativeBusy) return;
    const legs = buildCanonicalLegsPayload();
    const uCode = savedUniversalCode?.code || (bookingCodeInput.trim().toUpperCase().length >= 4 ? bookingCodeInput.trim().toUpperCase() : '');
    if (legs.length === 0 && !uCode) {
      setBookingMessage('Generate a slip, stage legs, or enter a universal code first to export.');
      return;
    }
    setNativeBusy(true);
    setBookingMessage(null);
    try {
      const res = await fetch('/api/booking-codes/native/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookmakerId,
          ...(uCode && legs.length === 0 ? { universalCode: uCode } : { legs }),
          ...(nativeCodeInput.trim() ? { nativeCode: nativeCodeInput.trim().toUpperCase() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Export failed.');
      setNativeBookmaker(bookmakerId);
      setNativeResult({
        mode: 'export',
        bookmakerId: data.bookmakerId,
        universalCode: data.universalCode,
        nativeCode: data.nativeCode ?? null,
        baselineOdds: Number(data.baselineOdds),
        shareText: data.shareText,
        legsCount: Array.isArray(data.resolvedLegs) ? data.resolvedLegs.length : 0,
      });
      if (data.shareText) {
        const copiedOk = await copyTextWithFallback(data.shareText);
        if (copiedOk) {
          setNativeCopied(true);
          window.setTimeout(() => setNativeCopied(false), 2000);
        }
      }
      setBookingMessage(
        `Exported ${bookmakerId.toUpperCase()} mapping (universal ${data.universalCode})${data.nativeCode ? ` · native ${data.nativeCode}` : ''}. Copied share payload.`
      );
    } catch (e) {
      setBookingMessage(e instanceof Error ? e.message : 'Unable to export native share code.');
    } finally {
      setNativeBusy(false);
    }
  };

  const handleImportNativeCode = async () => {
    const cleanNative = nativeCodeInput.trim().toUpperCase();
    if (!cleanNative || nativeBusy) {
      setBookingMessage('Enter a SportyBet, Betway, or 1xBet share code to import.');
      return;
    }
    setNativeBusy(true);
    setBookingMessage(null);
    try {
      const legs = buildCanonicalLegsPayload();
      const existingUniversal =
        savedUniversalCode?.code ||
        (loadedUniversalSlip?.code ?? '');
      const res = await fetch('/api/booking-codes/native/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookmakerId: nativeBookmaker,
          nativeCode: cleanNative,
          ...(existingUniversal ? { universalCode: existingUniversal } : legs.length > 0 ? { legs } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Import failed.');

      const resolved = Array.isArray(data.resolvedLegs) ? data.resolvedLegs : [];
      setNativeResult({
        mode: 'import',
        bookmakerId: data.bookmakerId,
        universalCode: data.universalCode,
        nativeCode: data.nativeCode,
        baselineOdds: Number(data.baselineOdds),
        legsCount: resolved.length,
      });
      setBookingCodeInput(data.universalCode);
      setLoadedUniversalSlip({
        code: data.universalCode,
        bookmaker: data.bookmakerId,
        nativeCode: data.nativeCode ?? null,
        slipType: data.slipType || 'MULTIPLE',
        baselineOdds: Number(data.baselineOdds),
        liveMappedOdds: data.mappedOdds !== null && data.mappedOdds !== undefined ? Number(data.mappedOdds) : null,
        accessCount: 1,
        expiresAtUtc: data.expiresAtUtc,
        legs: resolved,
      });
      if (resolved.length > 0 && onUpdateStagedZmwLegs) {
        const importedStaged: StagedZmwLeg[] = resolved.map((entry: {
          canonical: {
            homeTeam: string;
            awayTeam: string;
            competition: string;
            kickoffUtc: string;
            marketKey: string;
            selectionKey: string;
            referenceOdds: number;
          };
        }, i: number) => ({
          id: `${data.nativeCode}-${i}-${entry.canonical.homeTeam}-${entry.canonical.awayTeam}`
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-'),
          homeTeam: entry.canonical.homeTeam,
          awayTeam: entry.canonical.awayTeam,
          competition: entry.canonical.competition,
          matchDateCat: entry.canonical.kickoffUtc,
          market: entry.canonical.marketKey,
          selection: entry.canonical.selectionKey,
          certaintyScore: 0,
          odds: Number(Math.max(1.01, Number(entry.canonical.referenceOdds) || 1.25).toFixed(4)),
          source: 'slip_builder',
        }));
        onUpdateStagedZmwLegs(importedStaged);
      }
      setBookingMessage(
        `${data.imported ? 'Linked & saved' : 'Loaded'} ${data.bookmakerId.toUpperCase()} code ${data.nativeCode} ↔ universal ${data.universalCode}.`
      );
    } catch (e) {
      setBookingMessage(e instanceof Error ? e.message : 'Unable to import native share code.');
    } finally {
      setNativeBusy(false);
    }
  };

  const handleLookupBookingCode = async () => {
    const clean = bookingCodeInput.trim().toUpperCase();
    if (!clean || bookingLookupLoading) return;
    setBookingLookupLoading(true);
    setBookingMessage(null);
    setLoadedUniversalSlip(null);
    try {
      const res = await fetch(`/api/booking-codes/${encodeURIComponent(clean)}`);
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Booking code not found.');
      setLoadedBookingSlip({
        code: data.code,
        combinedOdds: Number(data.combinedOdds),
        slipType: data.slipType || 'MULTIPLE',
        stakeAmount: data.stakeAmount ?? null,
        accessCount: Number(data.accessCount || 0),
        expiresAtUtc: data.expiresAtUtc,
        legs: data.legs || [],
      });
    } catch (e) {
      setLoadedBookingSlip(null);
      setBookingMessage(e instanceof Error ? e.message : 'Unable to look up booking code.');
    } finally {
      setBookingLookupLoading(false);
    }
  };

  const handleResolveUniversalCode = async () => {
    const clean = bookingCodeInput.trim().toUpperCase();
    if (!clean || bookingLookupLoading) return;
    setBookingLookupLoading(true);
    setBookingMessage(null);
    setLoadedBookingSlip(null);
    try {
      const res = await fetch(
        `/api/booking-codes/universal/${encodeURIComponent(clean)}?bookmaker=${encodeURIComponent(targetBookmaker)}`
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Universal booking code not found.');
      setLoadedUniversalSlip({
        code: data.code,
        bookmaker: data.bookmaker,
        nativeCode: data.nativeCode ?? null,
        slipType: data.slipType || 'MULTIPLE',
        baselineOdds: Number(data.baselineOdds),
        liveMappedOdds: data.liveMappedOdds !== null && data.liveMappedOdds !== undefined ? Number(data.liveMappedOdds) : null,
        accessCount: Number(data.accessCount || 0),
        expiresAtUtc: data.expiresAtUtc,
        legs: Array.isArray(data.legs) ? data.legs : [],
      });
    } catch (e) {
      setLoadedUniversalSlip(null);
      setBookingMessage(e instanceof Error ? e.message : 'Unable to resolve universal booking code.');
    } finally {
      setBookingLookupLoading(false);
    }
  };

  const loadTrackedSlips = useCallback(async (sweep = false) => {
    setSettlingSlips(true);
    try {
      const res = await fetch(sweep ? '/api/results?sweep=true' : '/api/results');
      const data = (await res.json()) as ResultsSummaryResponse;
      if (res.ok && data.ok) {
        const list = Array.isArray(data.latestSlips) && data.latestSlips.length > 0
          ? data.latestSlips
          : Array.isArray(data.settledSlips)
            ? data.settledSlips
            : [];
        setTrackedSlips(list);
        if (data.date) setResultsDate(data.date);
      }
    } catch {
      // Keep previous slips state on transient network error
    } finally {
      setSettlingSlips(false);
    }
  }, []);

  const requestAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      requestAbortRef.current?.abort();
    };
  }, []);

  const generateSlip = useCallback(
    async (opts?: {
      size?: number;
      marketMode?: string;
      targetMarket?: string;
      minHitRate?: number;
      gateModeOption?: GateModeOption;
      windowHours?: number;
      includeAllTrackedLeagues?: boolean;
      bypassCache?: boolean;
    }) => {
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;

      const targetSize = opts?.size ?? size;
      const targetMode = opts?.marketMode ?? marketMode;
      const rawResolvedTarget = opts?.targetMarket !== undefined ? opts.targetMarket : targetMarket;
      const resolvedTarget =
        rawResolvedTarget && !/^(auto|all|all_markets|none|default)$/i.test(rawResolvedTarget.trim())
          ? rawResolvedTarget.trim()
          : '';
      const targetMin = opts?.minHitRate ?? minHitRate;
      const activeGateOpt = opts?.gateModeOption ?? gateModeOption;
      const { gateMode, allowRelaxedFallback } = resolveGateParams(activeGateOpt);
      const targetWindowHours = opts?.windowHours ?? windowHours;
      const targetAllLeagues = opts?.includeAllTrackedLeagues ?? includeAllTrackedLeagues;

      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/slips/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            size: targetSize,
            marketMode: targetMode,
            targetMarket: resolvedTarget || null,
            minHitRate: targetMin,
            gateMode,
            allowRelaxedFallback,
            windowHours: targetWindowHours,
            autoWidenWindow: true,
            includeAllTrackedLeagues: targetAllLeagues,
            bypassCache: Boolean(opts?.bypassCache),
          }),
        });
        const data = (await res.json()) as BetSlipResponse & { error?: string };
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Request failed (${res.status})`);
        }
        if (controller.signal.aborted) return;

        setSlip(data);
        if (onSwapPoolChange && Array.isArray(data.legs)) {
          onSwapPoolChange(data.legs);
        }
        void loadTrackedSlips(false);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : 'Unable to generate bet slip.');
      } finally {
        if (requestAbortRef.current === controller) {
          requestAbortRef.current = null;
          setLoading(false);
        }
      }
    },
    [
      gateModeOption,
      includeAllTrackedLeagues,
      loadTrackedSlips,
      marketMode,
      minHitRate,
      onSwapPoolChange,
      size,
      targetMarket,
      windowHours,
    ],
  );

  useEffect(() => {
    const cleanInit =
      initialTargetMarket && !/^(auto|all|all_markets|none|default)$/i.test(initialTargetMarket.trim())
        ? initialTargetMarket.trim()
        : '';
    if (cleanInit) {
      setTargetMarket(cleanInit);
      void generateSlip({ size: 5, marketMode: 'safest_overall', targetMarket: cleanInit, minHitRate: 0 });
    } else {
      setTargetMarket('');
      void generateSlip({ size: 5, marketMode: 'safest_overall', targetMarket: '', minHitRate: 0 });
    }
    void loadTrackedSlips(false);
  }, [initialTargetMarket]); // reload on mount or when navigating with a target market

  async function handleCopy() {
    if (!slip) return;
    try {
      await navigator.clipboard.writeText(buildCopyText(slip));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard permissions restricted
    }
  }

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-6xl space-y-5">
        <ZmwBankrollTracker
          stagedLegs={activeStagedLegs}
          onUpdateStagedLegs={handleUpdateStaged}
          onClearStagedLegs={handleClearStaged}
        />

        {/* Top Controls Header */}
        <section className="slip-card apex-glass-card rounded-xl border border-slate-200 p-4 sm:p-5 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
                  High-Confidence Bet Slip Builder
                </h1>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Unrestricted upcoming fixture scanner — pick any slip size and market mode in CAT (Africa/Lusaka).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                {SLIP_SIZE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setSize(preset);
                      void generateSlip({ size: preset });
                    }}
                    className={`min-h-[36px] rounded-md px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      size === preset
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {preset}G
                  </button>
                ))}
                <input
                  type="number"
                  min={1}
                  aria-label="Custom leg count"
                  value={size}
                  onChange={(e) => {
                    const next = Math.max(1, Number.parseInt(e.target.value, 10) || 1);
                    setSize(next);
                  }}
                  className="ml-1 h-8 w-14 rounded-md border border-slate-200 bg-white px-2 text-center font-mono text-xs font-semibold text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                />
              </div>

              <select
                aria-label="Market filter"
                value={marketMode}
                onChange={(e) => {
                  const next = e.target.value;
                  setMarketMode(next);
                  setTargetMarket('');
                  void generateSlip({ marketMode: next, targetMarket: '' });
                }}
                className="h-10 max-w-[230px] rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {MARKET_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setCatalogOpen((prev) => !prev)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  catalogOpen || targetMarket
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/50 dark:text-emerald-300'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                {targetMarket ? `Market: ${targetMarket}` : 'Auto — Best Stat-Backed Market'}
              </button>

              <select
                aria-label="Minimum empirical hit rate"
                value={minHitRate}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setMinHitRate(next);
                  void generateSlip({ minHitRate: next });
                }}
                className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 tabular-nums focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {MIN_HIT_RATE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Certainty gate mode"
                value={gateModeOption}
                onChange={(e) => {
                  const next = e.target.value as GateModeOption;
                  setGateModeOption(next);
                  void generateSlip({ gateModeOption: next, bypassCache: true });
                }}
                className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {GATE_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Fixture discovery window"
                value={windowHours}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setWindowHours(next);
                  void generateSlip({ windowHours: next, bypassCache: true });
                }}
                className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 tabular-nums focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {WINDOW_HOURS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                aria-pressed={includeAllTrackedLeagues}
                onClick={() => {
                  const next = !includeAllTrackedLeagues;
                  setIncludeAllTrackedLeagues(next);
                  void generateSlip({ includeAllTrackedLeagues: next, bypassCache: true });
                }}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  includeAllTrackedLeagues
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/50 dark:text-emerald-300'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                All Leagues
              </button>

              <button
                type="button"
                disabled={loading}
                onClick={() => void generateSlip({ bypassCache: true })}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                {loading ? 'Scanning...' : 'Generate'}
              </button>

              <button
                type="button"
                disabled={!slip || slip.legs.length === 0}
                onClick={() => void handleCopy()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy Slip
                  </>
                )}
              </button>
            </div>
          </div>

          {catalogOpen && (
            <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-800">
              <MarketCatalogBrowser
                compact
                selectedMarketName={targetMarket || null}
                selectedCategoryId={marketMode}
                onSelectMarket={(mkt: CatalogMarketItem) => {
                  setTargetMarket(mkt.name);
                  setMarketMode(mkt.categoryId);
                  void generateSlip({
                    marketMode: mkt.categoryId,
                    targetMarket: mkt.name,
                    bypassCache: true,
                  });
                }}
                onSelectCategory={(catId: string) => {
                  const nextMode = catId === 'all' ? 'safest_overall' : catId;
                  setTargetMarket('');
                  setMarketMode(nextMode);
                  if (catId !== 'all') {
                    void generateSlip({
                      marketMode: nextMode,
                      targetMarket: '',
                      bypassCache: true,
                    });
                  }
                }}
                onClearSelection={() => {
                  setTargetMarket('');
                  setMarketMode('safest_overall');
                  void generateSlip({ marketMode: 'safest_overall', targetMarket: '', bypassCache: true });
                }}
              />
            </div>
          )}

          {/* Summary Metrics */}
          {slip && (
            <div className="mt-4 space-y-3 border-t border-slate-100 pt-4 dark:border-slate-800">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Qualified Legs
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                    {slip.qualifiedCount} / {slip.requestedSize}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Coverage
                  </div>
                  <div
                    className={`mt-0.5 font-mono text-lg font-bold tracking-tight ${
                      slip.coverage_status === 'FULL'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : slip.coverage_status === 'PARTIAL'
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    {slip.coverage_status || (slip.qualifiedCount >= slip.requestedSize ? 'FULL' : slip.qualifiedCount > 0 ? 'PARTIAL' : 'EMPTY')}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Avg Empirical Hit
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
                    {slip.averageLegHitRate}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Combined Prob.
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                    {slip.combinedEmpiricalProbability}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Fair Acca Odds
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                    {slip.combinedFairOdds > 0 ? slip.combinedFairOdds.toFixed(2) : '—'}
                  </div>
                </div>
              </div>

              {slip.diagnostics && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-2.5 text-[11px] text-slate-600 tabular-nums dark:border-slate-800 dark:text-slate-400">
                  <span>
                    Discovered <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.discovered_total}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Eligible <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.upcoming_eligible}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Live/FT <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.excluded_live_or_ft}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Excluded by gate <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.excluded_by_gate}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Quarantined <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.quarantined}</strong>
                  </span>
                  {slip.diagnostics.excluded_by_window > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Outside window <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.diagnostics.excluded_by_window}</strong>
                      </span>
                    </>
                  )}
                  {slip.auto_widened && slip.requested_window_hours && slip.window_hours && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Window{' '}
                        <strong className="font-mono text-sky-700 dark:text-sky-300">
                          {slip.requested_window_hours}h → {slip.window_hours}h (auto)
                        </strong>
                      </span>
                    </>
                  )}
                  {slip.gate_mode_used && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Gate used <strong className="font-mono text-slate-900 dark:text-slate-200">{slip.gate_mode_used}</strong>
                        {typeof slip.below_threshold_count === 'number' && slip.below_threshold_count > 0
                          ? ` (${slip.below_threshold_count} below STRICT)`
                          : ''}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {errorMsg && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Automatic Lookahead Widening Notice */}
        {slip?.auto_widen_notice && (
          <div className="flex items-start gap-2.5 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-900 dark:border-sky-800/80 dark:bg-sky-950/30 dark:text-sky-200">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold">
                Lookahead Window Automatically Widened
                {slip.requested_window_hours && slip.window_hours
                  ? ` (${slip.requested_window_hours}h → ${slip.window_hours}h)`
                  : ''}
              </div>
              <p className="leading-relaxed">{slip.auto_widen_notice}</p>
            </div>
          </div>
        )}

        {/* Honest Shortfall / Coverage Banner */}
        {(slip?.shortfall_reason || slip?.shortfallNote) && (
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/30 dark:text-amber-200">
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  {slip.coverage_status === 'EMPTY'
                    ? 'Empty Slate — No Qualifying Legs'
                    : slip.coverage_status === 'PARTIAL'
                      ? `Partial Slip (${slip.qualifiedCount}/${slip.requestedSize})`
                      : 'Fallback Gate Notice'}
                </div>
                <p className="leading-relaxed">
                  <AnimatedSlipText
                    text={slip.shortfall_reason || slip.shortfallNote || ''}
                    paceMs={260}
                    className="text-amber-900 dark:text-amber-200"
                  />
                </p>
              </div>
            </div>
            {slip.coverage_status !== 'FULL' && ((slip.window_hours ?? windowHours) < 168 || gateModeOption === 'strict_only') && (
              <div className="flex items-center gap-2 shrink-0">
                {(slip.window_hours ?? windowHours) < 168 && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      const currentEff = slip.window_hours ?? windowHours;
                      const widened = currentEff < 48 ? 48 : currentEff < 72 ? 72 : 168;
                      setWindowHours(widened);
                      void generateSlip({ windowHours: widened, bypassCache: true });
                    }}
                    className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 whitespace-nowrap disabled:opacity-50 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
                  >
                    Widen to {(slip.window_hours ?? windowHours) < 48 ? '48h' : (slip.window_hours ?? windowHours) < 72 ? '72h' : '7d (168h)'}
                  </button>
                )}
                {gateModeOption === 'strict_only' && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setGateModeOption('strict_fallback');
                      void generateSlip({ gateModeOption: 'strict_fallback', bypassCache: true });
                    }}
                    className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 whitespace-nowrap disabled:opacity-50 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
                  >
                    Allow RELAXED Fallback
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Loading Skeleton */}
        {loading && !slip && (
          <div className="space-y-2.5" aria-busy="true">
            {Array.from({ length: 5 }).map((_, idx) => (
              <div
                key={idx}
                className="slip-card apex-glass-card h-[88px] rounded-xl border border-slate-200 dark:border-slate-800"
              />
            ))}
          </div>
        )}

        {/* Slip Legs Table / Rows */}
        {slip && slip.legs.length > 0 && (
          <section className="slip-card apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800">
              <div className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                {slip.slipId}
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-slate-500 tabular-nums dark:text-slate-400">
                  {slip.dailyWindow?.date || slip.targetDate} (CAT · Africa/Lusaka) · Scanned {slip.evaluatedCandidates} upcoming fixtures
                </span>
                <button
                  type="button"
                  disabled={bookingSaving}
                  onClick={() => {
                    void handleSaveBookingCode();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Hash className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  {savedBookingCode
                    ? `Code: ${savedBookingCode.code}`
                    : bookingSaving
                      ? 'Saving...'
                      : 'Save Booking Code'}
                </button>
                <button
                  type="button"
                  disabled={universalSaving}
                  onClick={() => {
                    void handleSaveUniversalCode();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-sky-300 bg-sky-50 px-2.5 py-1 text-[11px] font-semibold text-sky-900 hover:bg-sky-100 whitespace-nowrap disabled:opacity-60 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-200"
                >
                  <Globe className="h-3 w-3 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                  {savedUniversalCode
                    ? `Universal: ${savedUniversalCode.code}`
                    : universalSaving
                      ? 'Saving...'
                      : 'Save Universal Code'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const converted: StagedZmwLeg[] = slip.legs.map((leg) => ({
                      id: `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                      homeTeam: leg.homeTeam,
                      awayTeam: leg.awayTeam,
                      competition: leg.competition,
                      matchDateCat: leg.kickoffCat || formatKickoffCompact(leg.kickoffUtc),
                      market: leg.market,
                      selection: leg.selection,
                      certaintyScore: leg.certaintyScore,
                      odds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(2)),
                      tier: leg.below_threshold || leg.gate_tier === 'RELAXED' ? 'FALLBACK' : 'STRICT',
                      lowData: false,
                      source: 'slip_builder',
                    }));
                    handleUpdateStaged(converted);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                >
                  <Wallet className="h-3 w-3" aria-hidden="true" />
                  Stage in ZMW Tracker
                </button>
                <div
                  role="group"
                  aria-label="Slip layout view"
                  className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800"
                >
                  <button
                    type="button"
                    aria-pressed={legsViewMode === 'list'}
                    onClick={() => setLegsViewMode('list')}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                      legsViewMode === 'list'
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    <List className="h-3 w-3" aria-hidden="true" />
                    List
                  </button>
                  <button
                    type="button"
                    aria-pressed={legsViewMode === 'grid'}
                    onClick={() => setLegsViewMode('grid')}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                      legsViewMode === 'grid'
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    <LayoutGrid className="h-3 w-3" aria-hidden="true" />
                    Cards
                  </button>
                </div>
              </div>
            </div>

            {legsViewMode === 'grid' ? (
              <MatchFeedGrid
                loading={loading}
                timezone={slip.timezone || 'Africa/Lusaka'}
                windowHours={windowHours}
                onWindowChange={(hrs) => {
                  setWindowHours(hrs);
                  void generateSlip({ windowHours: hrs, bypassCache: true });
                }}
                onOpenLive={onOpenLive}
                selectedLegIds={activeStagedLegs.map((item) => item.id)}
                matches={[
                  ...slip.legs.map((leg): MatchFeedItem => {
                    const id = `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`
                      .toLowerCase()
                      .replace(/[^a-z0-9]+/g, '-');
                    const weighted = Math.min(
                      10,
                      Math.max(
                        0,
                        Math.min(
                          leg.sampleDepth?.homeWeightedMatches ?? 0,
                          leg.sampleDepth?.awayWeightedMatches ?? 0
                        )
                      )
                    );
                    const tier =
                      leg.below_threshold || leg.gate_tier === 'RELAXED' ? 'FALLBACK' : 'STRICT';
                    return {
                      id,
                      canonicalMatchId: String(leg.matchId),
                      homeTeam: leg.homeTeam,
                      awayTeam: leg.awayTeam,
                      competition: leg.competition,
                      kickoffUtc: leg.kickoffUtc,
                      marketKey: leg.market,
                      selectionKey: leg.selection,
                      referenceOdds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(2)),
                      certaintyPct: Number(leg.certaintyScore || 0),
                      weightedScore: Number(weighted.toFixed(1)),
                      tier,
                      lowData: false,
                      status: 'NS',
                    };
                  }),
                  ...(Array.isArray(slip.abstained_legs)
                    ? slip.abstained_legs.map((ab, idx): MatchFeedItem => {
                        const id = `baseline-${idx}-${ab.homeTeam}-${ab.awayTeam}`
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '-');
                        return {
                          id,
                          homeTeam: ab.homeTeam,
                          awayTeam: ab.awayTeam,
                          competition: ab.competition,
                          kickoffUtc: ab.kickoffUtc,
                          marketKey: '1X2',
                          selectionKey: 'HOME',
                          referenceOdds: 1.01,
                          certaintyPct: 50,
                          weightedScore: 4.0,
                          tier: 'BASELINE',
                          lowData: true,
                          status: 'NS',
                        };
                      })
                    : []),
                ]}
                onAddLeg={(leg, id) => {
                  if (activeStagedLegs.some((item) => item.id === id)) return;
                  handleUpdateStaged([
                    ...activeStagedLegs,
                    {
                      id,
                      homeTeam: leg.homeTeam,
                      awayTeam: leg.awayTeam,
                      competition: leg.competition,
                      matchDateCat: leg.kickoffUtc,
                      market: leg.marketKey,
                      selection: leg.selectionKey,
                      certaintyScore: leg.certaintyPct,
                      odds: leg.referenceOdds,
                      tier: leg.tier,
                      lowData: Boolean(leg.lowData),
                      source: 'slip_builder',
                    },
                  ]);
                }}
                onRemoveLeg={(id) => {
                  handleUpdateStaged(activeStagedLegs.filter((item) => item.id !== id));
                }}
              />
            ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {slip.legs.map((leg) => (
                <div
                  key={leg.matchId}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                      <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                        #{leg.legNumber}
                      </span>
                      <span className="font-medium text-slate-700 dark:text-slate-300">
                        {leg.competition}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{leg.kickoffCat || formatKickoffCompact(leg.kickoffUtc)}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        Memory {leg.sampleDepth.homeMatches}g/{leg.sampleDepth.awayMatches}g
                        {leg.sampleDepth.h2hMeetings > 0 ? ` (${leg.sampleDepth.h2hMeetings} H2H)` : ''}
                      </span>
                    </div>

                    <div className="text-sm font-semibold text-slate-950 dark:text-white">
                      {leg.match}
                    </div>

                    <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {leg.rationale}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center justify-between gap-4 border-t border-slate-100 pt-2.5 sm:justify-end sm:border-t-0 sm:pt-0 dark:border-slate-800">
                    <div className="text-left sm:text-right">
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {leg.market}
                      </div>
                      <div className="text-sm font-bold text-slate-950 dark:text-white">
                        {leg.selection}
                      </div>
                      <div className="font-mono text-xs text-emerald-700 tabular-nums dark:text-emerald-400">
                        {leg.empiricalHitRate}% hit · Fair {leg.fairOdds.toFixed(2)} · Gate {leg.certaintyScore}/100
                      </div>
                      {(leg.below_threshold || leg.gate_tier === 'RELAXED') && (
                        <div
                          title={leg.threshold_note || 'Qualified via RELAXED fallback gate (certainty >= 65 & weighted >= 6).'}
                          className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-400"
                        >
                          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                          Below STRICT threshold
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        const legId = `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '-');
                        const exists = activeStagedLegs.some((item) => item.id === legId);
                        if (exists) {
                          handleUpdateStaged(activeStagedLegs.filter((item) => item.id !== legId));
                        } else {
                          handleUpdateStaged([
                            ...activeStagedLegs,
                            {
                              id: legId,
                              homeTeam: leg.homeTeam,
                              awayTeam: leg.awayTeam,
                              competition: leg.competition,
                              matchDateCat: leg.kickoffUtc || leg.kickoffCat || new Date().toISOString(),
                              market: leg.market,
                              selection: leg.selection,
                              certaintyScore: leg.certaintyScore,
                              odds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(4)),
                              tier: leg.below_threshold || leg.gate_tier === 'RELAXED' ? 'FALLBACK' : 'STRICT',
                              lowData: false,
                              source: 'slip_builder',
                            },
                          ]);
                        }
                      }}
                      className={`inline-flex min-h-[36px] items-center gap-1 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                        activeStagedLegs.some(
                          (item) =>
                            item.id ===
                            `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`
                              .toLowerCase()
                              .replace(/[^a-z0-9]+/g, '-')
                        )
                          ? 'border-emerald-600 bg-emerald-600 text-white'
                          : 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                      }`}
                    >
                      {activeStagedLegs.some(
                        (item) =>
                          item.id ===
                          `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, '-')
                      ) ? (
                        <>
                          <Check className="h-3 w-3" aria-hidden="true" />
                          In Slip
                        </>
                      ) : (
                        <>
                          <Plus className="h-3 w-3" aria-hidden="true" />
                          Add to Slip
                        </>
                      )}
                    </button>

                    {onInspectMatch && (
                      <button
                        type="button"
                        onClick={() => onInspectMatch(leg.homeTeam, leg.awayTeam, leg.competition)}
                        title="Open full 4-pillar analysis in Chat"
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        Inspect
                        <ArrowRight className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            )}
          </section>
        )}

        {/* Empty State */}
        {!loading && slip && slip.legs.length === 0 && (
          <div className="slip-card apex-glass-card rounded-xl border border-slate-200 p-8 text-center space-y-3 dark:border-slate-800">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              No qualifying upcoming picks matched your active threshold filters.
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Try switching to Safest Overall or All Odds (No Min) and regenerating.
            </p>
            <button
              type="button"
              onClick={() => {
                setMarketMode('safest_overall');
                setTargetMarket('');
                setMinHitRate(0);
                void generateSlip({ marketMode: 'safest_overall', targetMarket: '', minHitRate: 0, bypassCache: true });
              }}
              className="inline-flex min-h-[40px] items-center rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              Reset to Safest Overall
            </button>
          </div>
        )}

        {/* Tracked Slips & Settled Outcomes */}
        <section className="slip-card apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white">
                  Tracked Slips &amp; Settled Outcomes
                </h2>
              </div>
              <p className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                Automatic 90-minute FT/AET/PEN verification &amp; ticket grading{resultsDate ? ` · ${resultsDate} CAT` : ' · Africa/Lusaka CAT'}
              </p>
            </div>

            <button
              type="button"
              disabled={settlingSlips}
              onClick={() => void loadTrackedSlips(true)}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${settlingSlips ? 'animate-spin' : ''}`} aria-hidden="true" />
              {settlingSlips ? 'Checking FT...' : 'Settle & Refresh Outcomes'}
            </button>
          </div>

          {trackedSlips.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
              Generated slips and tracked picks appear here automatically with live full-time outcome settlement.
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {trackedSlips.map((grp) => {
                const slipStatus = String(grp.status || 'PENDING').toUpperCase();
                const slipBadgeClass =
                  slipStatus === 'WON'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                    : slipStatus === 'LOST'
                      ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                      : slipStatus === 'VOID'
                        ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                const slipBadgeLabel =
                  slipStatus === 'WON'
                    ? '✅ WON'
                    : slipStatus === 'LOST'
                      ? '❌ LOST'
                      : slipStatus === 'VOID'
                        ? '⚪ VOID'
                        : '⏳ PENDING';

                return (
                  <div key={grp.slipId} className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-bold text-slate-900 dark:text-white">
                          {grp.slipId}
                        </span>
                        <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${slipBadgeClass}`}>
                          {slipBadgeLabel}
                        </span>
                        {grp.createdAt && (
                          <span className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                            {formatZambiaDateTimeCAT(grp.createdAt)}
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-slate-600 tabular-nums dark:text-slate-300">
                        {grp.won}W · {grp.lost}L · {grp.pending}P{grp.void > 0 ? ` · ${grp.void}V` : ''}
                      </div>
                    </div>

                    <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/60 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900/40">
                      {grp.legs.map((leg, legIdx) => {
                        const legStatus = String(leg.status || 'PENDING').toUpperCase();
                        const legPillClass =
                          legStatus === 'WON'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                            : legStatus === 'LOST'
                              ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                              : legStatus === 'VOID'
                                ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                        const legBadge =
                          leg.badge ||
                          (legStatus === 'WON'
                            ? '✅ WON'
                            : legStatus === 'LOST'
                              ? '❌ LOST'
                              : legStatus === 'VOID'
                                ? '⚪ VOID'
                                : '⏳ PENDING');

                        return (
                          <div
                            key={leg.predictionId || `${grp.slipId}-${legIdx}`}
                            className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                                {leg.league && (
                                  <span className="font-medium text-slate-700 dark:text-slate-300">
                                    {leg.league}
                                  </span>
                                )}
                                {(leg.kickoffCat || leg.matchDate) && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{leg.kickoffCat || `${leg.matchDate} CAT`}</span>
                                  </>
                                )}
                                {leg.outcomeReport?.finalScore ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white dark:bg-emerald-500/20 dark:text-emerald-300">
                                      {leg.outcomeReport.statusLabel || 'FINAL (FT)'}
                                    </span>
                                    <span className="font-mono font-bold text-slate-900 dark:text-white">
                                      FT: {leg.outcomeReport.finalScore}
                                    </span>
                                  </>
                                ) : leg.outcomeReport?.isPostponedOrVoid ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                      {leg.outcomeReport.statusLabel || 'POSTPONED / VOID'}
                                    </span>
                                  </>
                                ) : leg.outcomeReport?.normalizedStatus === 'PENDING_OUTCOME' ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300">
                                      {leg.outcomeReport.statusLabel || '⏳ AWAITING VERIFIED FINAL SCORE'}
                                    </span>
                                  </>
                                ) : null}
                              </div>

                              <div className="text-xs font-semibold text-slate-950 dark:text-white">
                                {leg.homeTeam} vs {leg.awayTeam}
                              </div>

                              {(leg.outcomeReport?.winnerCallout ||
                                leg.outcomeReport?.statusReason ||
                                leg.outcomeReport?.lastKnownStatus) && (
                                <div className="text-[11px] text-slate-600 dark:text-slate-300">
                                  {leg.outcomeReport?.winnerCallout}
                                  {leg.outcomeReport?.htScore ? ` (HT: ${leg.outcomeReport.htScore})` : ''}
                                  {leg.outcomeReport?.statusReason
                                    ? ` · ${leg.outcomeReport.statusReason}`
                                    : leg.outcomeReport?.lastKnownStatus
                                      ? ` · Last-known: ${leg.outcomeReport.lastKnownStatus}`
                                      : ''}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                              <div className="text-left sm:text-right">
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {leg.market}
                                </div>
                                <div className="text-xs font-bold text-slate-950 dark:text-white">
                                  {leg.selection}
                                </div>
                              </div>
                              <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold whitespace-nowrap ${legPillClass}`}>
                                {legBadge}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Shareable & Universal Booking Code Lookup */}
        <section className="rounded-xl border border-slate-200 bg-white/95 p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900/85">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Booking Code Lookup & Universal Resolver
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Load a standard slip code or resolve a universal canonical code to a bookmaker market format.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={bookingCodeInput}
                onChange={(e) => setBookingCodeInput(e.target.value.toUpperCase())}
                placeholder="e.g. 7K4MP9X"
                maxLength={12}
                className="w-32 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs font-semibold tracking-wider text-slate-900 uppercase dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <select
                value={targetBookmaker}
                onChange={(e) => setTargetBookmaker(e.target.value)}
                aria-label="Target bookmaker"
                className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="apex90">Apex 90</option>
                <option value="sportybet">SportyBet (Map)</option>
                <option value="betway">Betway (Map)</option>
                <option value="1xbet">1xBet (Map)</option>
              </select>
              <button
                type="button"
                disabled={bookingLookupLoading}
                onClick={() => {
                  void handleLookupBookingCode();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                Load Code
              </button>
              <button
                type="button"
                disabled={bookingLookupLoading}
                onClick={() => {
                  void handleResolveUniversalCode();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-60"
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                Resolve Universal
              </button>
            </div>
          </div>

          {bookingMessage && (
            <div className="mt-2.5 text-xs text-slate-700 dark:text-slate-300">
              {bookingMessage}
            </div>
          )}

          {loadedBookingSlip && (
            <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/20">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-mono font-bold text-emerald-800 dark:text-emerald-300">
                  {loadedBookingSlip.code} · {loadedBookingSlip.slipType}
                </span>
                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                  {loadedBookingSlip.legs.length} leg(s) · Odds:{' '}
                  <strong className="text-slate-900 dark:text-white">
                    {loadedBookingSlip.combinedOdds.toFixed(2)}x
                  </strong>
                  {loadedBookingSlip.stakeAmount !== null ? ` · Stake: ${loadedBookingSlip.stakeAmount.toFixed(2)}` : ''}
                  {` · Loaded ${loadedBookingSlip.accessCount}x`}
                </span>
              </div>
              <div className="mt-2 space-y-1">
                {loadedBookingSlip.legs.map((leg, i) => (
                  <div
                    key={`${leg.matchId}-${leg.marketId}-${i}`}
                    className="flex items-center justify-between rounded bg-white/80 px-2.5 py-1.5 text-[11px] dark:bg-slate-900/70"
                  >
                    <span className="truncate text-slate-800 dark:text-slate-200">
                      {leg.matchId} · <strong>{leg.outcomeId}</strong> ({leg.marketId})
                    </span>
                    <span className="ml-2 font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                      @{Number(leg.odds).toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {loadedUniversalSlip && (
            <div className="mt-3 rounded-lg border border-sky-200 bg-sky-50/50 p-3 dark:border-sky-900/60 dark:bg-sky-950/20">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-mono font-bold text-sky-900 dark:text-sky-300">
                  {loadedUniversalSlip.code} → {loadedUniversalSlip.bookmaker.toUpperCase()} ({loadedUniversalSlip.slipType})
                </span>
                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                  Baseline:{' '}
                  <strong className="text-slate-900 dark:text-white">
                    {loadedUniversalSlip.baselineOdds.toFixed(2)}x
                  </strong>
                  {loadedUniversalSlip.liveMappedOdds !== null
                    ? ` · Mapped Open: ${loadedUniversalSlip.liveMappedOdds.toFixed(2)}x`
                    : ' · Live Feed: N/A'}
                  {` · Views: ${loadedUniversalSlip.accessCount}`}
                </span>
              </div>
              <div className="mt-2 space-y-1">
                {loadedUniversalSlip.legs.map((entry, i) => (
                  <div
                    key={`${entry.canonical.homeTeam}-${entry.canonical.awayTeam}-${i}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded bg-white/80 px-2.5 py-1.5 text-[11px] dark:bg-slate-900/70"
                  >
                    <span className="text-slate-800 dark:text-slate-200">
                      <strong>{entry.canonical.homeTeam} vs {entry.canonical.awayTeam}</strong> ·{' '}
                      {entry.canonical.marketKey}/{entry.canonical.selectionKey}
                      {entry.mapped.nativeMarketId ? (
                        <span className="ml-1.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          → {entry.mapped.nativeMarketId}:{entry.mapped.nativeOutcomeId}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-2 font-mono font-semibold">
                      <span className="text-slate-700 dark:text-slate-300">
                        @{Number(entry.mapped.liveOdds ?? entry.canonical.referenceOdds).toFixed(2)}
                      </span>
                      <span
                        className={
                          entry.mapped.status === 'OPEN'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }
                      >
                        {entry.mapped.status}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* One-Click Native Bookmaker Share Code Export & Import */}
          <div className="mt-4 border-t border-slate-200 pt-3.5 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
                  Native Bookmaker Share Codes
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Export mapped market payloads in one click, or link/import a SportyBet, Betway, or 1xBet share code.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(['sportybet', 'betway', '1xbet'] as const).map((bm) => (
                  <button
                    key={bm}
                    type="button"
                    disabled={nativeBusy}
                    onClick={() => void handleExportNativeCode(bm)}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Download className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    Export {bm === 'sportybet' ? 'SportyBet' : bm === 'betway' ? 'Betway' : '1xBet'}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <select
                value={nativeBookmaker}
                onChange={(e) => setNativeBookmaker(e.target.value as 'sportybet' | 'betway' | '1xbet')}
                aria-label="Native bookmaker"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="sportybet">SportyBet</option>
                <option value="betway">Betway</option>
                <option value="1xbet">1xBet</option>
              </select>
              <input
                type="text"
                value={nativeCodeInput}
                onChange={(e) => setNativeCodeInput(e.target.value.toUpperCase())}
                placeholder="Native share code (e.g. SB92KX)"
                maxLength={40}
                className="min-w-[180px] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs font-semibold tracking-wider text-slate-900 uppercase dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <button
                type="button"
                disabled={nativeBusy || !nativeCodeInput.trim()}
                onClick={() => void handleImportNativeCode()}
                className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-60 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Import / Link
              </button>
            </div>

            {nativeResult && (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] dark:border-slate-800 dark:bg-slate-950/60">
                <div className="text-slate-700 dark:text-slate-300">
                  <strong className="uppercase">{nativeResult.bookmakerId}</strong>
                  {' · '}
                  {nativeResult.nativeCode ? (
                    <span className="font-mono font-semibold text-slate-950 dark:text-white">
                      {nativeResult.nativeCode}
                    </span>
                  ) : (
                    <span>Mapped bundle (no partner API key)</span>
                  )}
                  {' · '}
                  Universal <span className="font-mono font-semibold">{nativeResult.universalCode}</span>
                  {' · '}
                  {nativeResult.legsCount} leg(s) · {nativeResult.baselineOdds.toFixed(2)}x
                </div>
                {nativeResult.shareText && (
                  <button
                    type="button"
                    onClick={() => {
                      void copyTextWithFallback(nativeResult.shareText || '').then((ok) => {
                        if (ok) {
                          setNativeCopied(true);
                          window.setTimeout(() => setNativeCopied(false), 2000);
                        }
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    {nativeCopied ? (
                      <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    )}
                    {nativeCopied ? 'Copied!' : 'Copy Payload'}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
