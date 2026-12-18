import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Pie,
  PieChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { PredictionCardData } from '../types/chat';

type ChartViewMode = 'win_split' | 'extended_markets';

interface WinProbabilityChartProps {
  homeTeam: PredictionCardData['homeTeam'];
  awayTeam: PredictionCardData['awayTeam'];
  probabilities: PredictionCardData['probabilities'];
  calibratedMarkets?: PredictionCardData['calibratedMarkets'];
}

interface ProbabilityDatum {
  key: string;
  label: string;
  shortLabel: string;
  probability: number;
  fairOdds: string;
  color: string;
  dotClass: string;
  category: string;
}

function formatFairOdds(prob: number): string {
  if (!Number.isFinite(prob) || prob <= 0) return '—';
  return (100 / prob).toFixed(2);
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface CustomTooltipPayloadItem {
  payload?: ProbabilityDatum;
}

function ProbabilityTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: CustomTooltipPayloadItem[];
}) {
  const item = active && payload && payload.length > 0 ? payload[0]?.payload : undefined;
  if (!item) return null;

  return (
    <div className="rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-xs shadow-sm backdrop-blur-xs dark:border-slate-700 dark:bg-slate-900/95">
      <div className="font-semibold text-slate-900 dark:text-white">{item.label}</div>
      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{item.category}</div>
      <div className="mt-1.5 flex items-center gap-3 font-mono tabular-nums">
        <span className="font-bold text-slate-950 dark:text-white">{item.probability}%</span>
        <span className="text-slate-400" aria-hidden="true">
          ·
        </span>
        <span className="text-emerald-700 dark:text-emerald-400">Fair {item.fairOdds}</span>
      </div>
    </div>
  );
}

export function WinProbabilityChart({
  homeTeam,
  awayTeam,
  probabilities,
  calibratedMarkets,
}: WinProbabilityChartProps) {
  const [viewMode, setViewMode] = useState<ChartViewMode>('win_split');
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const animateChart = !prefersReducedMotion();

  const winSplitData = useMemo<ProbabilityDatum[]>(() => {
    const homeProb = clampPct(probabilities.home);
    const drawProb = clampPct(probabilities.draw);
    const awayProb = clampPct(probabilities.away);

    return [
      {
        key: 'home',
        label: `${homeTeam.name} Win`,
        shortLabel: `1 · ${homeTeam.short}`,
        probability: homeProb,
        fairOdds: formatFairOdds(homeProb),
        color: '#2563eb',
        dotClass: 'bg-blue-600',
        category: 'Home Full-Time Win',
      },
      {
        key: 'draw',
        label: 'Draw (X)',
        shortLabel: 'X · Draw',
        probability: drawProb,
        fairOdds: formatFairOdds(drawProb),
        color: '#64748b',
        dotClass: 'bg-slate-500',
        category: '90-Min Level Score',
      },
      {
        key: 'away',
        label: `${awayTeam.name} Win`,
        shortLabel: `2 · ${awayTeam.short}`,
        probability: awayProb,
        fairOdds: formatFairOdds(awayProb),
        color: '#7c3aed',
        dotClass: 'bg-violet-600',
        category: 'Away Full-Time Win',
      },
    ];
  }, [awayTeam.name, awayTeam.short, homeTeam.name, homeTeam.short, probabilities.away, probabilities.draw, probabilities.home]);

  const extendedMarketData = useMemo<ProbabilityDatum[]>(() => {
    const homeProb = clampPct(probabilities.home);
    const drawProb = clampPct(probabilities.draw);
    const awayProb = clampPct(probabilities.away);
    const dc1X = clampPct(homeProb + drawProb);
    const dcX2 = clampPct(drawProb + awayProb);
    const dc12 = clampPct(homeProb + awayProb);

    const rows: ProbabilityDatum[] = [
      {
        key: '1x',
        label: `${homeTeam.short} or Draw (1X)`,
        shortLabel: `1X · ${homeTeam.short}/D`,
        probability: dc1X,
        fairOdds: formatFairOdds(dc1X),
        color: '#0284c7',
        dotClass: 'bg-sky-600',
        category: 'Double Chance',
      },
      {
        key: 'x2',
        label: `Draw or ${awayTeam.short} (X2)`,
        shortLabel: `X2 · D/${awayTeam.short}`,
        probability: dcX2,
        fairOdds: formatFairOdds(dcX2),
        color: '#9333ea',
        dotClass: 'bg-purple-600',
        category: 'Double Chance',
      },
      {
        key: '12',
        label: `${homeTeam.short} or ${awayTeam.short} (12)`,
        shortLabel: '12 · No Draw',
        probability: dc12,
        fairOdds: formatFairOdds(dc12),
        color: '#475569',
        dotClass: 'bg-slate-600',
        category: 'Double Chance',
      },
    ];

    if (calibratedMarkets) {
      const over25 = clampPct(calibratedMarkets.over25);
      const bttsYes = clampPct(calibratedMarkets.bttsYes);
      rows.push(
        {
          key: 'over25',
          label: 'Over 2.5 Goals',
          shortLabel: 'Over 2.5',
          probability: over25,
          fairOdds: formatFairOdds(over25),
          color: '#059669',
          dotClass: 'bg-emerald-600',
          category: 'Goals Market',
        },
        {
          key: 'btts',
          label: 'Both Teams Score (Yes)',
          shortLabel: 'BTTS Yes',
          probability: bttsYes,
          fairOdds: formatFairOdds(bttsYes),
          color: '#0d9488',
          dotClass: 'bg-teal-600',
          category: 'Goals Market',
        },
      );
    }

    return rows;
  }, [awayTeam.short, calibratedMarkets, homeTeam.short, probabilities.away, probabilities.draw, probabilities.home]);

  const activeBars = viewMode === 'win_split' ? winSplitData : extendedMarketData;

  const leader = useMemo(() => {
    return [...winSplitData].sort((a, b) => b.probability - a.probability)[0] ?? winSplitData[0];
  }, [winSplitData]);

  const inspectedDatum = useMemo(() => {
    if (focusedKey) {
      const found =
        activeBars.find((d) => d.key === focusedKey) ??
        winSplitData.find((d) => d.key === focusedKey);
      if (found) return found;
    }
    return viewMode === 'win_split' ? leader : activeBars[0];
  }, [activeBars, focusedKey, leader, viewMode, winSplitData]);

  const barHeightClass =
    viewMode === 'win_split'
      ? 'h-[132px]'
      : activeBars.length > 3
        ? 'h-[172px]'
        : 'h-[132px]';

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-3 dark:border-slate-700/80 dark:bg-slate-900/45">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <span className="font-semibold text-slate-800 dark:text-slate-200">
            Pre-Match Probability Model
          </span>
          {calibratedMarkets && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                xG {calibratedMarkets.expectedGoalsHome.toFixed(2)} vs{' '}
                {calibratedMarkets.expectedGoalsAway.toFixed(2)}
              </span>
            </>
          )}
        </div>

        <div
          className="inline-flex items-center gap-0.5 rounded-lg bg-slate-200/75 p-0.5 dark:bg-slate-800"
          role="group"
          aria-label="Probability visualization mode"
        >
          <button
            type="button"
            onClick={() => {
              setViewMode('win_split');
              setFocusedKey(null);
            }}
            className={`whitespace-nowrap shrink-0 rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              viewMode === 'win_split'
                ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            1X2 Split
          </button>
          <button
            type="button"
            onClick={() => {
              setViewMode('extended_markets');
              setFocusedKey(null);
            }}
            className={`whitespace-nowrap shrink-0 rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              viewMode === 'extended_markets'
                ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            {calibratedMarkets ? 'Double Chance & Goals' : 'Double Chance'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[164px_1fr]">
        {/* Left: 1X2 Outcome Donut Gauge */}
        <div className="relative mx-auto h-[140px] w-[164px] shrink-0">
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <PieChart>
              <Pie
                data={winSplitData}
                dataKey="probability"
                nameKey="label"
                cx="50%"
                cy="50%"
                innerRadius={42}
                outerRadius={60}
                paddingAngle={2}
                startAngle={90}
                endAngle={-270}
                stroke="none"
                isAnimationActive={animateChart}
                animationDuration={450}
                onMouseEnter={(_, index) => {
                  const item = winSplitData[index];
                  if (item) setFocusedKey(item.key);
                }}
                onMouseLeave={() => setFocusedKey(null)}
              >
                {winSplitData.map((entry) => {
                  const dimmed =
                    focusedKey !== null &&
                    winSplitData.some((w) => w.key === focusedKey) &&
                    focusedKey !== entry.key;
                  return (
                    <Cell
                      key={entry.key}
                      fill={entry.color}
                      fillOpacity={dimmed ? 0.35 : 0.95}
                      className="cursor-pointer transition-opacity"
                    />
                  );
                })}
              </Pie>
              <Tooltip content={<ProbabilityTooltip />} />
            </PieChart>
          </ResponsiveContainer>

          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
            <span className="font-mono text-[10px] font-medium text-slate-500 dark:text-slate-400">
              {leader.key === 'draw' ? 'DRAW' : leader.key === 'home' ? homeTeam.short : awayTeam.short}
            </span>
            <span className="font-display text-lg font-bold leading-tight text-slate-950 tabular-nums dark:text-white">
              {leader.probability}%
            </span>
          </div>
        </div>

        {/* Right: Horizontal Recharts Probability Bars */}
        <div className={`w-full min-w-0 ${barHeightClass}`}>
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <BarChart
              data={activeBars}
              layout="vertical"
              margin={{ top: 4, right: 44, bottom: 4, left: 4 }}
              onMouseLeave={() => setFocusedKey(null)}
            >
              <CartesianGrid
                horizontal={false}
                strokeDasharray="3 3"
                stroke="#94a3b8"
                strokeOpacity={0.2}
              />
              <XAxis
                type="number"
                domain={[0, 100]}
                ticks={[0, 25, 50, 75, 100]}
                tickFormatter={(v: number) => `${v}%`}
                tick={{ fontSize: 10, fill: '#94a3b8' }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                type="category"
                dataKey="shortLabel"
                width={92}
                tick={{ fontSize: 11, fontWeight: 600, fill: '#64748b' }}
                axisLine={false}
                tickLine={false}
              />
              <ReferenceLine
                x={50}
                stroke="#10b981"
                strokeDasharray="3 3"
                strokeOpacity={0.45}
              />
              <Tooltip
                cursor={{ fill: 'rgba(148, 163, 184, 0.12)' }}
                content={<ProbabilityTooltip />}
              />
              <Bar
                dataKey="probability"
                radius={[0, 6, 6, 0]}
                barSize={18}
                isAnimationActive={animateChart}
                animationDuration={450}
                onMouseEnter={(_, index) => {
                  const item = activeBars[index];
                  if (item) setFocusedKey(item.key);
                }}
                onClick={(_, index) => {
                  const item = activeBars[index];
                  if (item) setFocusedKey(item.key);
                }}
              >
                {activeBars.map((entry) => (
                  <Cell
                    key={entry.key}
                    fill={entry.color}
                    fillOpacity={focusedKey && focusedKey !== entry.key ? 0.45 : 0.92}
                    className="cursor-pointer transition-opacity"
                  />
                ))}
                <LabelList
                  dataKey="probability"
                  position="right"
                  formatter={(v: unknown) => `${v}%`}
                  className="fill-slate-600 dark:fill-slate-300 font-mono text-[11px] font-bold"
                />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Interactive Focus Telemetry Strip */}
      {inspectedDatum && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-2 text-[11px] text-slate-600 tabular-nums dark:border-slate-700/80 dark:text-slate-300">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-xs ${inspectedDatum.dotClass}`}
              aria-hidden="true"
            />
            <span className="truncate font-semibold text-slate-900 dark:text-white">
              {inspectedDatum.label}
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-500 dark:text-slate-400">{inspectedDatum.category}</span>
          </div>
          <div className="font-mono font-semibold text-slate-800 dark:text-slate-200 shrink-0">
            {inspectedDatum.probability}% · Fair {inspectedDatum.fairOdds}
          </div>
        </div>
      )}
    </div>
  );
}
