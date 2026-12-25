import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Copy,
  Info,
  ListChecks,
  Loader2,
  ReceiptText,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { BetSlipLeg, StagedZmwLeg } from '../types/chat';
import {
  buildSwapCandidateKey,
  computeDrawerMetrics,
  copyTextWithFallback,
  formatCanonicalMarketLabel,
  formatCanonicalSelectionLabel,
  formatLocalKickoff,
  formatWhatsAppSlipText,
  inferCanonicalMarketKeyClient,
  inferCanonicalSelectionKeyClient,
  stagedLegToDrawerLeg,
  type DrawerLiveStatus,
  type DrawerSlipLeg,
} from '../lib/slipConvert';
import { LivePredictionStream, type StreamedSlipResult } from './LivePredictionStream';
import { AnimatedSlipText } from './AnimatedSlipText';

interface UniversalSlipDrawerProps {
  stagedLegs: StagedZmwLeg[];
  onUpdateStagedLegs: (legs: StagedZmwLeg[]) => void;
  onClearStagedLegs: () => void;
  swapPool?: BetSlipLeg[];
  mobileNavVisible?: boolean;
  onDesktopOpenChange?: (open: boolean) => void;
  inline?: boolean;
}

const CHECKED_STORAGE_KEY = 'apex90_universal_slip_checked_v1';
const STAKE_STORAGE_KEY = 'apex90_universal_slip_stake_v1';
const DESKTOP_OPEN_KEY = 'apex90_universal_slip_desktop_open_v1';

interface LegMappedInfo {
  found: boolean;
  nativeMarketId?: string;
  nativeOutcomeId?: string;
  status: string;
}

function statusClassName(status: DrawerLiveStatus): string {
  switch (status) {
    case 'OPEN':
      return 'text-emerald-700 dark:text-emerald-400';
    case 'LIVE':
      return 'text-amber-700 dark:text-amber-400';
    case 'SUSPENDED':
      return 'text-rose-700 dark:text-rose-400';
    case 'FT':
      return 'text-slate-500 dark:text-slate-400';
    default:
      return 'text-slate-500 dark:text-slate-400';
  }
}

function betSlipLegToStaged(leg: BetSlipLeg): StagedZmwLeg {
  const safeId = `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return {
    id: safeId || `leg-${Date.now()}`,
    homeTeam: leg.homeTeam,
    awayTeam: leg.awayTeam,
    competition: leg.competition,
    matchDateCat: leg.kickoffUtc || leg.kickoffCat || new Date(Date.now() + 6 * 3600_000).toISOString(),
    market: leg.market,
    selection: leg.selection,
    certaintyScore: leg.certaintyScore,
    odds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(4)),
    source: 'slip_builder',
  };
}

export function UniversalSlipDrawer({
  stagedLegs,
  onUpdateStagedLegs,
  onClearStagedLegs,
  swapPool = [],
  mobileNavVisible = true,
  onDesktopOpenChange,
  inline = false,
}: UniversalSlipDrawerProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(DESKTOP_OPEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [stakeText, setStakeText] = useState<string>(() => {
    if (typeof window === 'undefined') return '100';
    try {
      return window.localStorage.getItem(STAKE_STORAGE_KEY) || '100';
    } catch {
      return '100';
    }
  });
  const [checklistMode, setChecklistMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem(CHECKED_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });

  const [codeInput, setCodeInput] = useState('');
  const [activeCode, setActiveCode] = useState<string | null>(null);
  const [targetBookmaker, setTargetBookmaker] = useState<string>('apex90');
  const [savingCode, setSavingCode] = useState(false);
  const [loadingCode, setLoadingCode] = useState(false);
  const [swappingId, setSwappingId] = useState<string | null>(null);
  const [statusOverrides, setStatusOverrides] = useState<Record<string, DrawerLiveStatus>>({});
  const [mappedByIndex, setMappedByIndex] = useState<Record<string, LegMappedInfo>>({});
  const [sseConnected, setSseConnected] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [requestedGenLegs, setRequestedGenLegs] = useState<number>(5);
  const [allowFallbackTier, setAllowFallbackTier] = useState<boolean>(true);
  const [predictAllLeagues, setPredictAllLeagues] = useState<boolean>(true);
  const [autoGenerating, setAutoGenerating] = useState<boolean>(false);
  const [genMeta, setGenMeta] = useState<{
    coverageStatus: 'FULL' | 'PARTIAL' | 'EMPTY';
    generatedLegs: number;
    requestedLegs: number;
    shortfallReason: string | null;
    windowHoursUsed: number;
    requestedWindowHours?: number;
    windowAutoWidened?: boolean;
    windowNotice?: string | null;
    diagnostics: {
      discoveredTotal: number;
      upcomingEligible: number;
      excludedLiveOrFt: number;
      excludedByGate: number;
      quarantined: number;
    };
  } | null>(null);
  const [copiedText, setCopiedText] = useState(false);
  const [remoteSwapPool, setRemoteSwapPool] = useState<BetSlipLeg[]>([]);

  const eventSourceRef = useRef<EventSource | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);

  const showFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setFeedback(null), 3200);
  }, []);

  useEffect(() => {
    return () => {
      requestAbortRef.current?.abort();
      if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(DESKTOP_OPEN_KEY, desktopOpen ? '1' : '0');
    } catch {
      // ignore storage quota errors
    }
    onDesktopOpenChange?.(desktopOpen);
  }, [desktopOpen, onDesktopOpenChange]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STAKE_STORAGE_KEY, stakeText);
    } catch {
      // ignore storage quota errors
    }
  }, [stakeText]);

  useEffect(() => {
    try {
      window.localStorage.setItem(CHECKED_STORAGE_KEY, JSON.stringify(checkedIds));
    } catch {
      // ignore storage quota errors
    }
  }, [checkedIds]);

  // Connect live SSE status verification stream whenever an active universal code is saved/loaded
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    setSseConnected(false);
    if (!activeCode || typeof EventSource === 'undefined') return;

    const es = new EventSource(`/api/v1/slips/universal/${encodeURIComponent(activeCode)}/stream`);
    eventSourceRef.current = es;

    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.addEventListener('status', (evt) => {
      try {
        const payload = JSON.parse((evt as MessageEvent).data) as {
          statuses?: Array<{
            homeTeam: string;
            awayTeam: string;
            status: DrawerLiveStatus;
          }>;
        };
        if (Array.isArray(payload.statuses)) {
          const next: Record<string, DrawerLiveStatus> = {};
          for (const item of payload.statuses) {
            next[buildSwapCandidateKey(item.homeTeam, item.awayTeam)] = item.status;
          }
          setStatusOverrides((prev) => ({ ...prev, ...next }));
          setSseConnected(true);
        }
      } catch {
        // ignore malformed SSE chunk
      }
    });

    return () => {
      es.close();
      if (eventSourceRef.current === es) eventSourceRef.current = null;
      setSseConnected(false);
    };
  }, [activeCode]);

  const drawerLegs: DrawerSlipLeg[] = useMemo(
    () =>
      stagedLegs.map((leg) => {
        const key = buildSwapCandidateKey(leg.homeTeam, leg.awayTeam);
        return stagedLegToDrawerLeg(leg, statusOverrides[key]);
      }),
    [stagedLegs, statusOverrides]
  );

  const numericStake = Number.parseFloat(stakeText);
  const metrics = useMemo(
    () => computeDrawerMetrics(drawerLegs, Number.isFinite(numericStake) ? numericStake : 0),
    [drawerLegs, numericStake]
  );

  const checkedCount = useMemo(
    () => drawerLegs.filter((l) => Boolean(checkedIds[l.id])).length,
    [drawerLegs, checkedIds]
  );

  const tierCounts = useMemo(
    () =>
      stagedLegs.reduce(
        (acc, l) => {
          if (l.tier === 'STRICT') acc.STRICT += 1;
          else if (l.tier === 'FALLBACK') acc.FALLBACK += 1;
          else if (l.tier === 'BASELINE' || l.lowData) acc.BASELINE += 1;
          return acc;
        },
        { STRICT: 0, FALLBACK: 0, BASELINE: 0 }
      ),
    [stagedLegs]
  );

  const toggleChecklistItem = (id: string) => {
    setCheckedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleRemoveLeg = (id: string) => {
    onUpdateStagedLegs(stagedLegs.filter((l) => l.id !== id));
    setCheckedIds((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const fetchFallbackPool = async (): Promise<BetSlipLeg[]> => {
    try {
      const res = await fetch('/api/slips/daily');
      if (!res.ok) return [];
      const data = (await res.json()) as { legs?: BetSlipLeg[]; slip?: { legs?: BetSlipLeg[] } };
      const legs = Array.isArray(data.legs)
        ? data.legs
        : Array.isArray(data.slip?.legs)
          ? data.slip.legs
          : [];
      if (legs.length > 0) setRemoteSwapPool(legs);
      return legs;
    } catch {
      return [];
    }
  };

  const handleQuickSwap = async (legToReplace: StagedZmwLeg) => {
    if (swappingId) return;
    setSwappingId(legToReplace.id);
    try {
      let pool = [...swapPool, ...remoteSwapPool];
      const existingKeys = new Set(stagedLegs.map((l) => buildSwapCandidateKey(l.homeTeam, l.awayTeam)));
      let candidates = pool
        .filter((cand) => !existingKeys.has(buildSwapCandidateKey(cand.homeTeam, cand.awayTeam)))
        .sort((a, b) => (b.certaintyScore || 0) - (a.certaintyScore || 0));

      if (candidates.length === 0) {
        pool = await fetchFallbackPool();
        candidates = pool
          .filter((cand) => !existingKeys.has(buildSwapCandidateKey(cand.homeTeam, cand.awayTeam)))
          .sort((a, b) => (b.certaintyScore || 0) - (a.certaintyScore || 0));
      }

      if (candidates.length === 0) {
        showFeedback('No alternate high-confidence fixtures available right now.');
        return;
      }

      const replacement = betSlipLegToStaged(candidates[0]);
      onUpdateStagedLegs(stagedLegs.map((l) => (l.id === legToReplace.id ? replacement : l)));
      showFeedback(`Swapped in ${replacement.homeTeam} vs ${replacement.awayTeam}.`);
    } finally {
      setSwappingId(null);
    }
  };

  const handleGenerateUniversalCode = async () => {
    if (drawerLegs.length === 0 || savingCode) return;
    setSavingCode(true);
    try {
      const payload = {
        slipType: metrics.slipType,
        stakeAmount: metrics.stake > 0 ? metrics.stake : undefined,
        length: 7,
        legs: drawerLegs.map((l) => ({
          ...(l.canonicalMatchId ? { canonicalMatchId: l.canonicalMatchId } : {}),
          homeTeam: l.homeTeam,
          awayTeam: l.awayTeam,
          competition: l.competition,
          kickoffUtc: l.kickoffUtc,
          marketKey: inferCanonicalMarketKeyClient(l.marketKey || l.marketLabel),
          selectionKey: inferCanonicalSelectionKeyClient(l.selectionKey || l.selectionLabel, l.homeTeam, l.awayTeam),
          ...(l.line !== undefined ? { line: l.line } : {}),
          referenceOdds: Number(Math.max(1.01, l.odds).toFixed(4)),
        })),
      };

      const res = await fetch('/api/v1/slips/universal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not save universal booking code.');
      }

      setActiveCode(data.code);
      setCodeInput(data.code);

      if (Array.isArray(data.legs)) {
        const nextStatus: Record<string, DrawerLiveStatus> = {};
        for (const item of data.legs) {
          if (item.homeTeam && item.awayTeam && item.liveStatus) {
            nextStatus[buildSwapCandidateKey(item.homeTeam, item.awayTeam)] = item.liveStatus;
          }
        }
        setStatusOverrides((prev) => ({ ...prev, ...nextStatus }));
      }
      showFeedback(`Code ${data.code} saved (valid 48h).`);
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : 'Unable to save booking code.');
    } finally {
      setSavingCode(false);
    }
  };

  const handleLoadUniversalCode = async () => {
    const clean = codeInput.trim().toUpperCase();
    if (!clean || loadingCode) return;
    setLoadingCode(true);
    try {
      const res = await fetch(
        `/api/v1/slips/universal/${encodeURIComponent(clean)}?bookmaker=${encodeURIComponent(targetBookmaker)}`
      );
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Universal booking code not found.');
      }

      const incomingLegs: StagedZmwLeg[] = (Array.isArray(data.legs) ? data.legs : []).map(
        (leg: {
          homeTeam: string;
          awayTeam: string;
          competition: string;
          kickoffUtc: string;
          marketKey: string;
          selectionKey: string;
          referenceOdds: number;
          liveStatus?: DrawerLiveStatus;
          mapped?: LegMappedInfo | null;
        }, idx: number) => ({
          id: `${data.code}-${idx}-${leg.homeTeam}-${leg.awayTeam}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
          homeTeam: leg.homeTeam,
          awayTeam: leg.awayTeam,
          competition: leg.competition,
          matchDateCat: leg.kickoffUtc,
          market: formatCanonicalMarketLabel(leg.marketKey),
          selection: formatCanonicalSelectionLabel(leg.selectionKey),
          certaintyScore: 0,
          odds: Number(Math.max(1.01, Number(leg.referenceOdds) || 1.25).toFixed(4)),
          source: 'slip_builder',
        })
      );

      const nextStatus: Record<string, DrawerLiveStatus> = {};
      const nextMapped: Record<string, LegMappedInfo> = {};
      const adapterLegMap = new Map<number, LegMappedInfo>();
      if (Array.isArray(data.adapterMappings?.legs)) {
        data.adapterMappings.legs.forEach((entry: { legIndex: number; mapped?: LegMappedInfo | null }) => {
          if (typeof entry.legIndex === 'number' && entry.mapped) {
            adapterLegMap.set(entry.legIndex, entry.mapped);
          }
        });
      }
      (Array.isArray(data.legs) ? data.legs : []).forEach((leg: {
        homeTeam: string;
        awayTeam: string;
        liveStatus?: DrawerLiveStatus;
        mapped?: LegMappedInfo | null;
      }, idx: number) => {
        const key = buildSwapCandidateKey(leg.homeTeam, leg.awayTeam);
        if (leg.liveStatus) nextStatus[key] = leg.liveStatus;
        const separateMapped = adapterLegMap.get(idx) ?? leg.mapped ?? null;
        if (separateMapped) nextMapped[key] = separateMapped;
      });

      setStatusOverrides(nextStatus);
      setMappedByIndex(nextMapped);
      onUpdateStagedLegs(incomingLegs);
      setActiveCode(data.code);
      if (data.stakeAmount !== null && data.stakeAmount !== undefined) {
        setStakeText(String(data.stakeAmount));
      }
      setGenMeta(null);
      showFeedback(`Loaded ${data.code} (${incomingLegs.length} legs · ${String(data.bookmaker).toUpperCase()}).`);
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : 'Unable to load universal code.');
    } finally {
      setLoadingCode(false);
    }
  };

  const handleAutoGenerate = async (overrides?: {
    allowFallbackTier?: boolean;
    predictAllLeagues?: boolean;
    expansionStepsHours?: number[];
  }) => {
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;

    setAutoGenerating(true);
    const effectiveFallback = overrides?.allowFallbackTier ?? allowFallbackTier;
    const effectiveAllLeagues = overrides?.predictAllLeagues ?? predictAllLeagues;
    const effectiveSteps = overrides?.expansionStepsHours ?? [24, 48, 72, 168];
    try {
      const stakeNum = Number(stakeText);
      const res = await fetch('/api/v1/slips/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          requestedLegs: requestedGenLegs,
          stakeAmount: Number.isFinite(stakeNum) && stakeNum > 0 ? stakeNum : null,
          persistCode: true,
          ruleOverrides: {
            allowFallbackTier: effectiveFallback,
            allowPartialSlips: true,
            predictAllLeagues: effectiveAllLeagues,
            expansionStepsHours: effectiveSteps,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Unable to generate slip.');
      }
      if (controller.signal.aborted) return;

      const nextLegs: StagedZmwLeg[] = (Array.isArray(data.legs) ? data.legs : []).map(
        (
          leg: {
            homeTeam: string;
            awayTeam: string;
            competition: string;
            kickoffUtc: string;
            marketKey: string;
            selectionKey: string;
            referenceOdds: number;
            certaintyPct: number;
            tier?: 'STRICT' | 'FALLBACK' | 'BASELINE';
            lowData?: boolean;
          },
          idx: number
        ) => ({
          id: `${data.bookingCode || 'gen'}-${idx}-${leg.homeTeam}-${leg.awayTeam}`
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-'),
          homeTeam: leg.homeTeam,
          awayTeam: leg.awayTeam,
          competition: leg.competition,
          matchDateCat: leg.kickoffUtc,
          market: formatCanonicalMarketLabel(leg.marketKey),
          selection: formatCanonicalSelectionLabel(leg.selectionKey),
          certaintyScore: Number(leg.certaintyPct || 0),
          odds: Number(Math.max(1.01, Number(leg.referenceOdds) || 1.25).toFixed(4)),
          tier: leg.tier,
          lowData: Boolean(leg.lowData || leg.tier === 'BASELINE'),
          source: 'slip_builder',
        })
      );
      setGenMeta({
        coverageStatus: data.coverageStatus,
        generatedLegs: Number(data.generatedLegs || 0),
        requestedLegs: Number(data.requestedLegs || requestedGenLegs),
        shortfallReason: data.shortfallReason ?? null,
        windowHoursUsed: Number(data.windowHoursUsed || 72),
        requestedWindowHours: data.requestedWindowHours ? Number(data.requestedWindowHours) : undefined,
        windowAutoWidened: Boolean(data.windowAutoWidened),
        windowNotice: data.windowNotice ?? null,
        diagnostics: data.diagnostics,
      });
      if (nextLegs.length > 0) {
        onUpdateStagedLegs(nextLegs);
        setCheckedIds({});
      }
      if (data.bookingCode) {
        setActiveCode(data.bookingCode);
        setCodeInput(data.bookingCode);
      } else {
        setActiveCode(null);
      }
      showFeedback(
        `${data.coverageStatus}: ${data.generatedLegs}/${data.requestedLegs} legs (${data.windowHoursUsed}h window).`
      );
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      showFeedback(err instanceof Error ? err.message : 'Auto-generate failed.');
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
        setAutoGenerating(false);
      }
    }
  };

  const handleStreamResult = useCallback(
    (slip: StreamedSlipResult, fromCache?: boolean) => {
      const nextLegs: StagedZmwLeg[] = (Array.isArray(slip.legs) ? slip.legs : []).map(
        (leg, idx) => ({
          id: `stream-${idx}-${leg.homeTeam}-${leg.awayTeam}`
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-'),
          homeTeam: leg.homeTeam,
          awayTeam: leg.awayTeam,
          competition: leg.competition,
          matchDateCat: leg.kickoffUtc,
          market: formatCanonicalMarketLabel(leg.marketKey),
          selection: formatCanonicalSelectionLabel(leg.selectionKey),
          certaintyScore: Number(leg.certaintyPct || 0),
          odds: Number(Math.max(1.01, Number(leg.referenceOdds) || 1.25).toFixed(4)),
          tier: leg.tier,
          lowData: Boolean(leg.lowData || leg.tier === 'BASELINE'),
          source: 'slip_builder',
        })
      );

      setGenMeta({
        coverageStatus: slip.coverageStatus,
        generatedLegs: Number(slip.generatedLegs || 0),
        requestedLegs: Number(slip.requestedLegs || requestedGenLegs),
        shortfallReason: slip.shortfallReason ?? null,
        windowHoursUsed: Number(slip.windowHoursUsed || 72),
        requestedWindowHours: slip.requestedWindowHours
          ? Number(slip.requestedWindowHours)
          : undefined,
        windowAutoWidened: Boolean(slip.windowAutoWidened),
        windowNotice: slip.windowNotice ?? null,
        diagnostics: slip.diagnostics,
      });

      if (nextLegs.length > 0) {
        onUpdateStagedLegs(nextLegs);
        setCheckedIds({});
        setActiveCode(null);
      }

      showFeedback(
        `${slip.coverageStatus}: ${slip.generatedLegs}/${slip.requestedLegs} legs (${slip.windowHoursUsed}h window${fromCache ? ' · cached' : ''}).`
      );
    },
    [onUpdateStagedLegs, requestedGenLegs, showFeedback]
  );

  const handleCopyCode = async () => {
    const codeToCopy = activeCode || codeInput.trim().toUpperCase();
    if (!codeToCopy) {
      showFeedback('Generate or enter a booking code first.');
      return;
    }
    const ok = await copyTextWithFallback(codeToCopy);
    if (ok) {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } else {
      showFeedback('Could not copy code automatically.');
    }
  };

  const handleCopySlipText = async () => {
    if (drawerLegs.length === 0) {
      showFeedback('Add at least one leg to copy slip text.');
      return;
    }
    const text = formatWhatsAppSlipText(drawerLegs, {
      code: activeCode,
      stake: metrics.stake,
      combinedOdds: metrics.combinedOdds,
      potentialReturn: metrics.potentialReturn,
      slipType: metrics.slipType,
      coverageStatus: genMeta?.coverageStatus,
      requestedLegs: genMeta?.requestedLegs,
      currencySymbol: 'ZMW ',
      tiers: stagedLegs.map((l) => l.tier),
    });
    const ok = await copyTextWithFallback(text);
    if (ok) {
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 2000);
    } else {
      showFeedback('Could not copy slip text automatically.');
    }
  };

  const renderDrawerBody = (onClose: (() => void) | null, isMobileSheet: boolean) => (
    <div className="flex h-full min-h-0 flex-col bg-white text-slate-900 dark:bg-[#101725] dark:text-[#F8FAFC]">
      {isMobileSheet && (
        <div className="flex justify-center pt-2.5 pb-1 shrink-0">
          <div className="h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden="true" />
        </div>
      )}

      {/* Drawer Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 shrink-0 dark:border-slate-800">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap">
              Bet Slip
            </h2>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums">
              {metrics.count} · {metrics.slipType === 'SINGLE' ? 'Single' : 'Multiple'}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            {activeCode ? (
              <>
                <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                  {activeCode}
                </span>
                <span aria-hidden="true">·</span>
                <span>{sseConnected ? 'Live sync' : 'Saved'}</span>
              </>
            ) : (
              <span>Universal slip · local timezone</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {metrics.count > 0 && (
            <button
              type="button"
              onClick={() => {
                onClearStagedLegs();
                setCheckedIds({});
                setActiveCode(null);
              }}
              aria-label="Clear all selections"
              title="Clear all"
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-rose-400"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close bet slip"
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Load Universal Code + Bookmaker Selector */}
      <div className="border-b border-slate-200 px-4 py-2.5 shrink-0 dark:border-slate-800">
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleLoadUniversalCode();
            }}
            placeholder="Load code (e.g. 7K4MP9X)"
            maxLength={12}
            aria-label="Universal booking code"
            className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 font-mono text-xs font-semibold tracking-wider text-slate-900 uppercase placeholder:font-sans placeholder:font-normal placeholder:tracking-normal placeholder:normal-case focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
          />
          <select
            value={targetBookmaker}
            onChange={(e) => setTargetBookmaker(e.target.value)}
            aria-label="Bookmaker adapter"
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-xs font-medium text-slate-800 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value="apex90">Apex 90</option>
            <option value="sportybet">SportyBet</option>
            <option value="betway">Betway</option>
            <option value="1xbet">1xBet</option>
          </select>
          <button
            type="button"
            disabled={loadingCode || !codeInput.trim()}
            onClick={() => void handleLoadUniversalCode()}
            className="min-h-[36px] rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
          >
            {loadingCode ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : 'Load'}
          </button>
        </div>

        {/* Auto-Generate Controls (POST /api/v1/slips/generate) */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <select
            value={requestedGenLegs}
            onChange={(e) => setRequestedGenLegs(Number(e.target.value))}
            aria-label="Target leg count"
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-base sm:text-[11px] font-medium text-slate-800 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
          >
            {[3, 5, 8, 10, 15, 20].map((n) => (
              <option key={n} value={n}>
                {n} legs
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-pressed={predictAllLeagues}
            onClick={() => setPredictAllLeagues((v) => !v)}
            className={`min-h-[32px] rounded-lg border px-2 text-[11px] font-semibold whitespace-nowrap transition-colors ${
              predictAllLeagues
                ? 'border-sky-400 bg-sky-50 text-sky-800 dark:border-sky-700 dark:bg-sky-950/50 dark:text-sky-300'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-400'
            }`}
          >
            {predictAllLeagues ? 'All Leagues' : 'Tracked Only'}
          </button>
          <button
            type="button"
            aria-pressed={allowFallbackTier}
            onClick={() => setAllowFallbackTier((v) => !v)}
            className={`min-h-[32px] rounded-lg border px-2 text-[11px] font-semibold whitespace-nowrap transition-colors ${
              allowFallbackTier
                ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-400'
            }`}
          >
            {allowFallbackTier ? '65%+ Fallback' : 'Strict Only'}
          </button>
          <button
            type="button"
            disabled={autoGenerating}
            onClick={() => void handleAutoGenerate()}
            className="inline-flex min-h-[32px] flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-600 px-2.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap"
          >
            {autoGenerating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{autoGenerating ? 'Scanning...' : 'Generate Slip'}</span>
          </button>
        </div>

        {/* Live SSE Deep-Search Progress Stream */}
        <div className="mt-2">
          <LivePredictionStream
            requestedLegs={requestedGenLegs}
            allowFallbackTier={allowFallbackTier}
            predictAllLeagues={predictAllLeagues}
            onResult={handleStreamResult}
          />
        </div>

        {genMeta && (
          <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-700 dark:border-slate-800 dark:bg-[#080C14]/70 dark:text-slate-300">
            <div className="flex items-center justify-between gap-2">
              <span
                className={`font-mono font-bold tabular-nums ${
                  genMeta.coverageStatus === 'FULL'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : genMeta.coverageStatus === 'PARTIAL'
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {genMeta.coverageStatus} · {genMeta.generatedLegs}/{genMeta.requestedLegs} ·{' '}
                {genMeta.windowAutoWidened && genMeta.requestedWindowHours
                  ? `${genMeta.requestedWindowHours}h→${genMeta.windowHoursUsed}h`
                  : `${genMeta.windowHoursUsed}h`}
              </span>
            </div>
            {genMeta.windowNotice && (
              <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-sky-200 bg-sky-50 px-2 py-1.5 text-[10px] leading-snug text-sky-900 dark:border-sky-800/80 dark:bg-sky-950/40 dark:text-sky-200">
                <Info className="mt-0.5 h-3 w-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                <AnimatedSlipText
                  text={genMeta.windowNotice}
                  paceMs={200}
                  showCursor={false}
                  className="text-sky-900 dark:text-sky-200"
                />
              </div>
            )}
            {genMeta.shortfallReason && (
              <p className="mt-1 leading-snug text-slate-600 dark:text-slate-400">
                <AnimatedSlipText
                  text={genMeta.shortfallReason}
                  paceMs={260}
                  className="text-slate-600 dark:text-slate-400"
                />
              </p>
            )}
            {(tierCounts.STRICT > 0 || tierCounts.FALLBACK > 0 || tierCounts.BASELINE > 0) && (
              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] tabular-nums">
                <span className="text-emerald-700 dark:text-emerald-400">Strict:{tierCounts.STRICT}</span>
                <span className="text-amber-700 dark:text-amber-400">Fallback:{tierCounts.FALLBACK}</span>
                <span className="text-sky-700 dark:text-sky-400">Baseline:{tierCounts.BASELINE}</span>
              </div>
            )}
            {genMeta.diagnostics && (
              <div className="mt-1 font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                D:{genMeta.diagnostics.discoveredTotal} · E:{genMeta.diagnostics.upcomingEligible} · L:{genMeta.diagnostics.excludedLiveOrFt} · G:{genMeta.diagnostics.excludedByGate} · Q:{genMeta.diagnostics.quarantined}
              </div>
            )}
            {genMeta.coverageStatus !== 'FULL' && genMeta.windowHoursUsed < 168 && (
              <button
                type="button"
                disabled={autoGenerating}
                onClick={() => {
                  setAllowFallbackTier(true);
                  void handleAutoGenerate({
                    allowFallbackTier: true,
                    expansionStepsHours:
                      genMeta.windowHoursUsed < 120 ? [24, 48, 72, 120] : [24, 48, 72, 120, 168],
                  });
                }}
                className="mt-2 flex min-h-[34px] w-full items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 text-[11px] font-semibold text-emerald-800 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 whitespace-nowrap dark:text-[#22C55E]"
              >
                {genMeta.windowHoursUsed < 120 ? 'Widen Window to 120h & Retry' : 'Widen to 168h & Retry'}
              </button>
            )}
          </div>
        )}

        {activeCode && (
          <div className="mt-2 flex items-center gap-1.5">
            <div className="min-w-0 flex-1 rounded-lg border border-dashed border-emerald-500/50 bg-emerald-50/70 px-2.5 py-1.5 font-mono text-[11px] font-bold tracking-wider text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950/30 dark:text-emerald-300">
              <AnimatedSlipText
                text={`CODE: ${activeCode}`}
                mode="word"
                shimmer
                paceMs={90}
                showCursor={false}
                className="text-emerald-800 dark:text-emerald-300"
              />
            </div>
            <button
              type="button"
              onClick={() => void handleCopyCode()}
              className="min-h-[30px] rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {copiedCode ? 'Copied!' : 'Copy'}
            </button>
          </div>
        )}

        {checklistMode && metrics.count > 0 && (
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400">
            <span>Checklist mode active — tap placed legs</span>
            <span className="font-mono font-semibold tabular-nums">
              {checkedCount}/{metrics.count}
            </span>
          </div>
        )}
      </div>

      {/* Scrollable Selections List */}
      <div className="flex-1 overflow-y-auto px-4 py-2 divide-y divide-slate-100 dark:divide-slate-800/80">
        {drawerLegs.length === 0 ? (
          <div className="flex h-full min-h-[180px] flex-col items-center justify-center px-4 text-center">
            <ReceiptText className="h-8 w-8 text-slate-300 dark:text-slate-700" aria-hidden="true" />
            <p className="mt-3 text-sm font-semibold text-slate-800 dark:text-slate-200">
              Your slip is empty
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Tap <strong className="font-semibold text-slate-700 dark:text-slate-200">Run Live Deep Search</strong> or add matches from the feed.
            </p>
          </div>
        ) : (
          drawerLegs.map((leg, idx) => {
            const rawStaged = stagedLegs[idx];
            const key = buildSwapCandidateKey(leg.homeTeam, leg.awayTeam);
            const mapped = mappedByIndex[key];
            const isChecked = Boolean(checkedIds[leg.id]);
            const tierAccent =
              rawStaged?.tier === 'STRICT'
                ? 'border-l-[3px] border-l-emerald-500 pl-2.5'
                : rawStaged?.tier === 'FALLBACK'
                  ? 'border-l-[3px] border-l-amber-500 pl-2.5'
                  : rawStaged?.tier === 'BASELINE' || rawStaged?.lowData
                    ? 'border-l-[3px] border-l-sky-500 pl-2.5'
                    : '';
            return (
              <div
                key={leg.id}
                className={`py-3 transition-opacity ${tierAccent} ${isChecked && checklistMode ? 'opacity-60' : 'opacity-100'}`}
              >
                <div className="flex items-start gap-2.5">
                  {checklistMode && (
                    <button
                      type="button"
                      onClick={() => toggleChecklistItem(leg.id)}
                      aria-label={isChecked ? 'Mark leg unplaced' : 'Mark leg placed'}
                      className="mt-0.5 inline-flex min-h-[44px] min-w-[36px] -ml-1.5 items-center justify-center rounded-lg text-emerald-600 hover:bg-slate-100 shrink-0 dark:text-emerald-400 dark:hover:bg-slate-800"
                    >
                      {isChecked ? (
                        <CheckSquare className="h-5 w-5" aria-hidden="true" />
                      ) : (
                        <Square className="h-5 w-5 text-slate-400 dark:text-slate-500" aria-hidden="true" />
                      )}
                    </button>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <p
                        className={`text-xs font-semibold leading-snug text-slate-950 dark:text-white ${
                          isChecked && checklistMode ? 'line-through' : ''
                        }`}
                      >
                        {leg.homeTeam} vs {leg.awayTeam}
                      </p>
                      <span className="font-mono text-xs font-bold text-emerald-700 tabular-nums shrink-0 dark:text-emerald-400">
                        @{leg.odds.toFixed(2)}
                      </span>
                    </div>

                    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="truncate max-w-[160px]">{leg.competition}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatLocalKickoff(leg.kickoffUtc)}</span>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <div className="min-w-0 text-[11px] font-medium text-slate-800 dark:text-slate-200">
                        <span>{leg.marketLabel}</span>
                        <span className="mx-1 text-slate-400" aria-hidden="true">—</span>
                        <strong className="font-semibold">{leg.selectionLabel}</strong>
                        <span className={`ml-2 font-mono text-[10px] font-bold ${statusClassName(leg.status)}`}>
                          {leg.status}
                        </span>
                        {rawStaged?.tier && (
                          <span
                            className={`ml-2 font-mono text-[10px] font-bold ${
                              rawStaged.tier === 'STRICT'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : rawStaged.tier === 'FALLBACK'
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-sky-700 dark:text-sky-400'
                            }`}
                          >
                            {rawStaged.tier}
                            {rawStaged.lowData ? ' · LOW DATA' : ''}
                          </span>
                        )}
                        {rawStaged && rawStaged.certaintyScore > 0 && (
                          <span className="ml-1.5 font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                            {rawStaged.certaintyScore.toFixed(0)}%
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={swappingId !== null}
                          onClick={() => rawStaged && void handleQuickSwap(rawStaged)}
                          aria-label={`Swap ${leg.homeTeam} vs ${leg.awayTeam}`}
                          title="Swap with next highest-confidence fixture"
                          className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                        >
                          {swappingId === leg.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveLeg(leg.id)}
                          aria-label={`Remove ${leg.homeTeam} vs ${leg.awayTeam}`}
                          title="Remove selection"
                          className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-rose-400"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {mapped && mapped.nativeMarketId && targetBookmaker !== 'apex90' && (
                      <div className="mt-1 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {targetBookmaker}: {mapped.nativeMarketId} · {mapped.nativeOutcomeId} ({mapped.status})
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer Totals + Convert & Code Bar */}
      <div className="border-t border-slate-200 bg-slate-50/90 px-4 py-3 pb-safe shrink-0 dark:border-slate-800 dark:bg-slate-950/70">
        {feedback && (
          <div className="mb-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
            {feedback}
          </div>
        )}

        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-slate-600 dark:text-slate-400">Combined Odds</span>
          <span className="font-mono text-sm font-bold text-slate-950 tabular-nums dark:text-white">
            <AnimatedSlipText
              text={metrics.combinedOdds > 0 ? `@${metrics.combinedOdds.toFixed(2)}` : '@0.00'}
              mode="word"
              shimmer
              showCursor={false}
              className="text-slate-950 dark:text-white"
            />
          </span>
        </div>

        <div className="mt-2 grid grid-cols-2 gap-2">
          <label className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700/80 dark:bg-[#192338]">
            <span className="text-slate-500 dark:text-slate-400">Stake (ZMW)</span>
            <input
              type="number"
              min="0"
              step="10"
              value={stakeText}
              onChange={(e) => setStakeText(e.target.value)}
              className="w-16 bg-transparent text-right font-mono text-base sm:text-xs font-semibold text-slate-950 tabular-nums focus:outline-none dark:text-white"
            />
          </label>
          <div className="flex flex-col justify-center rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-right dark:border-slate-700/80 dark:bg-[#192338]">
            <span className="text-[10px] leading-none text-slate-500 dark:text-slate-400">Est. Return</span>
            <span className="mt-0.5 font-mono text-xs font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
              ZMW {metrics.potentialReturn.toFixed(2)}
            </span>
          </div>
        </div>

        <button
          type="button"
          disabled={metrics.count === 0 || savingCode}
          onClick={() => void handleGenerateUniversalCode()}
          className="mt-2.5 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
        >
          {savingCode ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Saving Universal Code…
            </>
          ) : activeCode ? (
            `Save New Code (Current: ${activeCode})`
          ) : (
            'Generate Universal Booking Code'
          )}
        </button>

        {/* One-Tap Copy & Convert Bar */}
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyCode()}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700/80 dark:bg-[#192338] dark:text-slate-100 dark:hover:bg-slate-800"
          >
            {copiedCode ? (
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{copiedCode ? 'Copied!' : 'Copy Code'}</span>
          </button>

          <button
            type="button"
            onClick={() => setChecklistMode((prev) => !prev)}
            className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-semibold whitespace-nowrap transition-colors ${
              checklistMode
                ? 'border-emerald-600 bg-emerald-600 text-white'
                : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-[#192338] dark:text-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Checklist</span>
          </button>
        </div>

        <button
          type="button"
          disabled={drawerLegs.length === 0}
          onClick={() => void handleCopySlipText()}
          className="mt-1.5 flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-[11px] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700/80 dark:bg-[#192338] dark:text-slate-100 dark:hover:bg-slate-800"
        >
          {copiedText ? (
            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          ) : (
            <ReceiptText className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{copiedText ? 'Copied WhatsApp Slip!' : 'Copy WhatsApp Slip'}</span>
        </button>
      </div>
    </div>
  );

  if (inline) {
    return renderDrawerBody(null, false);
  }

  return (
    <>
      {/* Desktop: Pinned Right-Hand Collapsible Panel */}
      <div className="hidden lg:block">
        {!desktopOpen && (
          <button
            type="button"
            onClick={() => setDesktopOpen(true)}
            aria-label="Open Universal Bet Slip panel"
            className="fixed right-0 top-1/2 z-30 -translate-y-1/2 flex flex-col items-center gap-2 rounded-l-xl border border-r-0 border-slate-200 bg-white px-2.5 py-3 shadow-md transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-slate-800"
          >
            <ChevronLeft className="h-4 w-4 text-slate-600 dark:text-slate-300" aria-hidden="true" />
            <span className="font-mono text-xs font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
              {metrics.count}
            </span>
            <span className="text-[10px] font-semibold tracking-wide text-slate-600 [writing-mode:vertical-rl] rotate-180 dark:text-slate-300">
              Bet Slip
            </span>
            {metrics.combinedOdds > 0 && (
              <span className="font-mono text-[10px] font-semibold text-slate-500 tabular-nums dark:text-slate-400">
                {metrics.combinedOdds.toFixed(2)}x
              </span>
            )}
          </button>
        )}

        <aside
          aria-label="Universal Bet Slip panel"
          className={`fixed right-0 top-[57px] bottom-0 z-30 w-[390px] border-l border-slate-200 shadow-xl transition-transform duration-200 ease-out dark:border-[rgba(148,163,184,0.12)] ${
            desktopOpen ? 'translate-x-0' : 'translate-x-full pointer-events-none'
          }`}
        >
          {desktopOpen && (
            <button
              type="button"
              onClick={() => setDesktopOpen(false)}
              aria-label="Collapse Universal Bet Slip panel"
              className="absolute -left-7 top-6 flex h-12 w-7 items-center justify-center rounded-l-lg border border-r-0 border-slate-200 bg-white text-slate-600 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          {renderDrawerBody(() => setDesktopOpen(false), false)}
        </aside>
      </div>

      {/* Mobile: Persistent Bottom Floating Badge + Slide-Up Sheet */}
      <div className="lg:hidden">
        {!mobileOpen && (
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            className={`fixed left-3 right-3 z-30 flex min-h-[44px] touch-manipulation items-center justify-between rounded-xl bg-slate-900 px-4 text-white shadow-lg transition-transform active:scale-[0.99] dark:bg-emerald-700 ${
              mobileNavVisible
                ? 'bottom-[calc(56px+env(safe-area-inset-bottom,0px))]'
                : 'bottom-[calc(12px+env(safe-area-inset-bottom,0px))]'
            }`}
          >
            <div className="flex items-center gap-2 text-xs font-semibold whitespace-nowrap">
              <ReceiptText className="h-4 w-4 text-emerald-400 dark:text-emerald-200" aria-hidden="true" />
              <span>
                Slip · {metrics.count} {metrics.count === 1 ? 'selection' : 'selections'}
              </span>
            </div>
            <div className="flex items-center gap-2 font-mono text-xs font-bold tabular-nums whitespace-nowrap">
              <span>{metrics.combinedOdds > 0 ? `${metrics.combinedOdds.toFixed(2)}x` : 'Open'}</span>
            </div>
          </button>
        )}

        {mobileOpen && (
          <div className="fixed inset-0 z-50 flex flex-col justify-end">
            <div
              className="absolute inset-0 bg-black/50 backdrop-blur-[2px]"
              onClick={() => setMobileOpen(false)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Universal Bet Slip"
              className="relative flex max-h-[88dvh] w-full flex-col overflow-hidden overscroll-contain rounded-t-2xl pb-[env(safe-area-inset-bottom,0px)] shadow-2xl"
            >
              {renderDrawerBody(() => setMobileOpen(false), true)}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
