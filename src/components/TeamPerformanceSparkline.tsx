import { useId, useMemo, useState } from 'react';
import { TrendingDown, TrendingUp, Minus } from 'lucide-react';
import type { FormResult, MatchPerformancePoint } from '../types/chat';

type SparklineMode = 'cumulative' | 'match';

interface TeamSparklineInput {
  name: string;
  short: string;
  form: FormResult[];
  performanceHistory?: MatchPerformancePoint[];
}

interface TeamPerformanceSparklineProps {
  homeTeam: TeamSparklineInput;
  awayTeam: TeamSparklineInput;
}

interface ComputedTeamSeries {
  pointsEarned: number[];
  cumulativePoints: number[];
  totalPoints: number;
  maxPossiblePoints: number;
  winRate: number;
  slope: number;
  trendLabel: 'Improving' | 'Steady' | 'Dipping';
  details: MatchPerformancePoint[];
}

function resultToPoints(result: FormResult): number {
  if (result === 'W') return 3;
  if (result === 'D') return 1;
  return 0;
}

function computeOlsSlope(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += values[i];
    sumXY += i * values[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

function buildTeamSeries(team: TeamSparklineInput): ComputedTeamSeries {
  const history =
    team.performanceHistory && team.performanceHistory.length > 0
      ? team.performanceHistory
      : team.form.map((res) => ({
          result: res,
          points: resultToPoints(res),
        }));

  const pointsEarned = history.map((item) =>
    typeof item.points === 'number' ? item.points : resultToPoints(item.result),
  );

  let running = 0;
  const cumulativePoints = pointsEarned.map((pts) => {
    running += pts;
    return running;
  });

  const n = pointsEarned.length;
  const maxPossiblePoints = n * 3;
  const wins = history.filter((item) => item.result === 'W').length;
  const winRate = n > 0 ? Math.round((wins / n) * 100) : 0;
  const slope = computeOlsSlope(pointsEarned);

  let trendLabel: 'Improving' | 'Steady' | 'Dipping' = 'Steady';
  if (slope >= 0.25) {
    trendLabel = 'Improving';
  } else if (slope <= -0.25) {
    trendLabel = 'Dipping';
  }

  return {
    pointsEarned,
    cumulativePoints,
    totalPoints: running,
    maxPossiblePoints,
    winRate,
    slope,
    trendLabel,
    details: history,
  };
}

function buildSmoothPath(coords: Array<{ x: number; y: number }>): string {
  if (coords.length === 0) return '';
  if (coords.length === 1) return `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;

  let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const curr = coords[i];
    const next = coords[i + 1];
    const ctrlX = (curr.x + next.x) / 2;
    d += ` C ${ctrlX.toFixed(1)} ${curr.y.toFixed(1)}, ${ctrlX.toFixed(1)} ${next.y.toFixed(1)}, ${next.x.toFixed(1)} ${next.y.toFixed(1)}`;
  }
  return d;
}

function buildAreaPath(coords: Array<{ x: number; y: number }>, baselineY: number): string {
  if (coords.length < 2) return '';
  const line = buildSmoothPath(coords);
  const last = coords[coords.length - 1];
  const first = coords[0];
  return `${line} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
}

function TrendIcon({ trend }: { trend: 'Improving' | 'Steady' | 'Dipping' }) {
  if (trend === 'Improving') {
    return <TrendingUp className="h-3.5 w-3.5 text-emerald-600 shrink-0" aria-hidden="true" />;
  }
  if (trend === 'Dipping') {
    return <TrendingDown className="h-3.5 w-3.5 text-red-600 shrink-0" aria-hidden="true" />;
  }
  return <Minus className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />;
}

export function TeamPerformanceSparkline({
  homeTeam,
  awayTeam,
}: TeamPerformanceSparklineProps) {
  const uid = useId().replace(/:/g, '');
  const [mode, setMode] = useState<SparklineMode>('cumulative');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const homeSeries = useMemo(() => buildTeamSeries(homeTeam), [homeTeam]);
  const awaySeries = useMemo(() => buildTeamSeries(awayTeam), [awayTeam]);

  const maxCount = Math.max(
    homeSeries.pointsEarned.length,
    awaySeries.pointsEarned.length,
  );

  if (maxCount === 0) {
    return (
      <div className="px-4 py-4">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-700">Historical Performance Trend</span>
          <span className="text-slate-400">Form unverified</span>
        </div>
        <p className="mt-1.5 text-xs text-slate-500">
          Recent verified match sequence was not returned for this fixture.
        </p>
      </div>
    );
  }

  const width = 440;
  const height = 112;
  const padLeft = 28;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const baselineY = padTop + plotH;

  const homeValues =
    mode === 'cumulative' ? homeSeries.cumulativePoints : homeSeries.pointsEarned;
  const awayValues =
    mode === 'cumulative' ? awaySeries.cumulativePoints : awaySeries.pointsEarned;

  const yMax = mode === 'cumulative' ? Math.max(maxCount * 3, 3) : 3;
  const yTicks =
    mode === 'cumulative'
      ? [0, Math.round(yMax / 2), yMax]
      : [0, 1, 3];

  const getX = (idx: number, count: number): number => {
    if (maxCount <= 1) return padLeft + plotW / 2;
    const offset = maxCount - count;
    return padLeft + ((offset + idx) / (maxCount - 1)) * plotW;
  };

  const getY = (val: number): number => {
    const ratio = Math.min(1, Math.max(0, val / yMax));
    return padTop + plotH - ratio * plotH;
  };

  const homeCoords = homeValues.map((val, idx) => ({
    x: getX(idx, homeValues.length),
    y: getY(val),
    val,
    detail: homeSeries.details[idx],
    slotIndex: maxCount - homeValues.length + idx,
  }));

  const awayCoords = awayValues.map((val, idx) => ({
    x: getX(idx, awayValues.length),
    y: getY(val),
    val,
    detail: awaySeries.details[idx],
    slotIndex: maxCount - awayValues.length + idx,
  }));

  const homeLinePath = buildSmoothPath(homeCoords);
  const awayLinePath = buildSmoothPath(awayCoords);
  const homeAreaPath = buildAreaPath(homeCoords, baselineY);
  const awayAreaPath = buildAreaPath(awayCoords, baselineY);

  const inspectedSlot = activeIndex ?? maxCount - 1;
  const homePoint = homeCoords.find((c) => c.slotIndex === inspectedSlot) ?? null;
  const awayPoint = awayCoords.find((c) => c.slotIndex === inspectedSlot) ?? null;

  const formatScoreSuffix = (detail?: MatchPerformancePoint): string => {
    if (
      detail &&
      typeof detail.goalsFor === 'number' &&
      typeof detail.goalsAgainst === 'number'
    ) {
      const opp = detail.opponent ? ` vs ${detail.opponent}` : '';
      return ` (${detail.goalsFor}-${detail.goalsAgainst}${opp})`;
    }
    return '';
  };

  return (
    <div className="px-4 py-4 space-y-3">
      {/* Header & Interactive Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="font-semibold text-slate-700 dark:text-slate-200">Historical Performance Trend</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">Last {maxCount} matches</span>
        </div>

        <div
          className="inline-flex items-center gap-0.5 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800"
          role="group"
          aria-label="Sparkline metric mode"
        >
          <button
            type="button"
            onClick={() => setMode('cumulative')}
            className={`whitespace-nowrap shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
              mode === 'cumulative'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Cumulative pts
          </button>
          <button
            type="button"
            onClick={() => setMode('match')}
            className={`whitespace-nowrap shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
              mode === 'match'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Per match
          </button>
        </div>
      </div>

      {/* Team Summary Metrics (Legend + OLS Momentum Slope) */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs dark:border-slate-700/80 dark:bg-slate-900/60">
          <div className="flex items-center gap-2 min-w-0">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-blue-600 dark:bg-cyan-400" aria-hidden="true" />
            <span className="truncate font-semibold text-slate-900 dark:text-white">{homeTeam.short}</span>
            <span className="text-slate-400" aria-hidden="true">·</span>
            <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
              {homeSeries.totalPoints}/{homeSeries.maxPossiblePoints} pts
            </span>
          </div>
          <div className="flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap shrink-0">
            <TrendIcon trend={homeSeries.trendLabel} />
            <span>{homeSeries.trendLabel}</span>
            <span className="text-slate-400">({homeSeries.winRate}% W)</span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs dark:border-slate-700/80 dark:bg-slate-900/60">
          <div className="flex items-center gap-2 min-w-0">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-violet-600 dark:bg-amber-400" aria-hidden="true" />
            <span className="truncate font-semibold text-slate-900 dark:text-white">{awayTeam.short}</span>
            <span className="text-slate-400" aria-hidden="true">·</span>
            <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
              {awaySeries.totalPoints}/{awaySeries.maxPossiblePoints} pts
            </span>
          </div>
          <div className="flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap shrink-0">
            <TrendIcon trend={awaySeries.trendLabel} />
            <span>{awaySeries.trendLabel}</span>
            <span className="text-slate-400">({awaySeries.winRate}% W)</span>
          </div>
        </div>
      </div>

      {/* Responsive SVG Dual Sparkline */}
      <div className="rounded-lg border border-slate-200 bg-white px-2.5 pt-2 pb-1.5 dark:border-slate-700/80 dark:bg-slate-950/60">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-28 w-full select-none overflow-visible"
          role="img"
          aria-label={`Historical form sparkline comparing ${homeTeam.name} and ${awayTeam.name} over last ${maxCount} matches`}
          onMouseLeave={() => setActiveIndex(null)}
        >
          <defs>
            <linearGradient id={`home-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#2563eb" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#2563eb" stopOpacity="0.01" />
            </linearGradient>
            <linearGradient id={`away-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#7c3aed" stopOpacity="0.14" />
              <stop offset="100%" stopColor="#7c3aed" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Horizontal Y-Axis Gridlines & Labels */}
          {yTicks.map((tick) => {
            const y = getY(tick);
            const tickLabel =
              mode === 'match'
                ? tick === 3
                  ? 'W'
                  : tick === 1
                    ? 'D'
                    : 'L'
                : String(tick);
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeWidth="1"
                  strokeDasharray={tick === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-400 font-mono text-[9px] tabular-nums"
                >
                  {tickLabel}
                </text>
              </g>
            );
          })}

          {/* Vertical Reference Guide for Active Match Slot */}
          {(() => {
            const guideX = getX(inspectedSlot, maxCount);
            return (
              <line
                x1={guideX}
                y1={padTop}
                x2={guideX}
                y2={baselineY}
                stroke="#cbd5e1"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
            );
          })()}

          {/* Soft Area Fills */}
          {awayAreaPath && (
            <path d={awayAreaPath} fill={`url(#away-grad-${uid})`} />
          )}
          {homeAreaPath && (
            <path d={homeAreaPath} fill={`url(#home-grad-${uid})`} />
          )}

          {/* Away Sparkline Curve */}
          {awayLinePath && (
            <path
              d={awayLinePath}
              fill="none"
              stroke="#7c3aed"
              strokeWidth="2"
              strokeDasharray="5 3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Home Sparkline Curve */}
          {homeLinePath && (
            <path
              d={homeLinePath}
              fill="none"
              stroke="#2563eb"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Away Nodes */}
          {awayCoords.map((pt) => {
            const isSelected = pt.slotIndex === inspectedSlot;
            return (
              <circle
                key={`away-${pt.slotIndex}`}
                cx={pt.x}
                cy={pt.y}
                r={isSelected ? 4.5 : 3}
                fill="#7c3aed"
                stroke="#ffffff"
                strokeWidth="1.5"
              />
            );
          })}

          {/* Home Nodes */}
          {homeCoords.map((pt) => {
            const isSelected = pt.slotIndex === inspectedSlot;
            return (
              <circle
                key={`home-${pt.slotIndex}`}
                cx={pt.x}
                cy={pt.y}
                r={isSelected ? 4.75 : 3.25}
                fill="#2563eb"
                stroke="#ffffff"
                strokeWidth="1.5"
              />
            );
          })}

          {/* X-Axis Match Labels & Interactive Hover Hit Zones */}
          {Array.from({ length: maxCount }).map((_, slotIdx) => {
            const cx = getX(slotIdx, maxCount);
            const slotWidth = maxCount > 1 ? plotW / (maxCount - 1) : plotW;
            const isSelected = slotIdx === inspectedSlot;
            const label =
              slotIdx === 0
                ? 'M1 (Oldest)'
                : slotIdx === maxCount - 1
                  ? `M${maxCount} (Latest)`
                  : `M${slotIdx + 1}`;
            return (
              <g key={`slot-${slotIdx}`}>
                <text
                  x={cx}
                  y={height - 5}
                  textAnchor={
                    slotIdx === 0 && maxCount > 2
                      ? 'start'
                      : slotIdx === maxCount - 1 && maxCount > 2
                        ? 'end'
                        : 'middle'
                  }
                  className={`font-mono text-[9px] tabular-nums ${
                    isSelected ? 'fill-slate-800 font-semibold' : 'fill-slate-400'
                  }`}
                >
                  {label}
                </text>
                <rect
                  x={Math.max(padLeft - 6, cx - slotWidth / 2)}
                  y={0}
                  width={slotWidth}
                  height={height}
                  fill="transparent"
                  className="cursor-pointer"
                  tabIndex={0}
                  role="button"
                  aria-label={`Inspect match ${slotIdx + 1} performance`}
                  onMouseEnter={() => setActiveIndex(slotIdx)}
                  onFocus={() => setActiveIndex(slotIdx)}
                  onClick={() => setActiveIndex(slotIdx)}
                />
              </g>
            );
          })}
        </svg>

        {/* Interactive Match Detail Bar */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-1.5 text-[11px] text-slate-600 tabular-nums">
          <span className="font-mono font-medium text-slate-500">
            Match {inspectedSlot + 1}/{maxCount}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            {homePoint && (
              <span className="text-blue-700">
                <strong className="font-semibold">{homeTeam.short}</strong>{' '}
                {homePoint.detail.result} ({homePoint.val} pts{formatScoreSuffix(homePoint.detail)})
              </span>
            )}
            {awayPoint && (
              <span className="text-violet-700">
                <strong className="font-semibold">{awayTeam.short}</strong>{' '}
                {awayPoint.detail.result} ({awayPoint.val} pts{formatScoreSuffix(awayPoint.detail)})
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
