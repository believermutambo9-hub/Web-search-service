import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Database,
  Layers,
  Search,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  CatalogMarketItem,
  MarketCategoryItem,
  MarketsCatalogResponse,
} from '../types/chat';

interface MarketCatalogBrowserProps {
  selectedMarketName?: string | null;
  selectedCategoryId?: string | null;
  onSelectMarket?: (market: CatalogMarketItem) => void;
  onSelectCategory?: (categoryId: string) => void;
  onClearSelection?: () => void;
  onAnalyzeInChat?: (market: CatalogMarketItem, homeTeam?: string, awayTeam?: string) => void;
  compact?: boolean;
  showMatchQuickTester?: boolean;
}

export function MarketCatalogBrowser({
  selectedMarketName = null,
  selectedCategoryId = null,
  onSelectMarket,
  onSelectCategory,
  onClearSelection,
  onAnalyzeInChat,
  compact = false,
  showMatchQuickTester = false,
}: MarketCatalogBrowserProps) {
  const [catalog, setCatalog] = useState<MarketsCatalogResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeCategory, setActiveCategory] = useState<string>(selectedCategoryId || 'all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [testHome, setTestHome] = useState<string>('Arsenal');
  const [testAway, setTestAway] = useState<string>('Chelsea');

  useEffect(() => {
    if (selectedCategoryId && selectedCategoryId !== activeCategory) {
      setActiveCategory(selectedCategoryId);
    }
  }, [selectedCategoryId]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    fetch('/api/markets')
      .then(async (res) => {
        const data = (await res.json()) as MarketsCatalogResponse & { error?: string };
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Failed to load market catalog (${res.status})`);
        }
        if (active) setCatalog(data);
      })
      .catch((err) => {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : 'Unable to load markets.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const categories: MarketCategoryItem[] = catalog?.categories || [];
  const totalMarkets = catalog?.totalMarkets || 220;

  const filteredGrouped = useMemo(() => {
    if (!catalog) return [];
    const q = searchQuery.trim().toLowerCase();
    const catFilter = activeCategory !== 'all' ? activeCategory : '';

    return catalog.grouped
      .filter((grp) => !catFilter || grp.id === catFilter)
      .map((grp) => {
        const markets = !q
          ? grp.markets
          : grp.markets.filter(
              (m) =>
                m.name.toLowerCase().includes(q) ||
                m.description.toLowerCase().includes(q) ||
                m.categoryName.toLowerCase().includes(q) ||
                m.requiredData.some((r) => r.toLowerCase().includes(q)),
            );
        return { ...grp, markets };
      })
      .filter((grp) => grp.markets.length > 0);
  }, [activeCategory, catalog, searchQuery]);

  const filteredTotal = useMemo(
    () => filteredGrouped.reduce((sum, g) => sum + g.markets.length, 0),
    [filteredGrouped],
  );

  const selectedMarketObj = useMemo(() => {
    if (!catalog || !selectedMarketName) return null;
    const lower = selectedMarketName.trim().toLowerCase();
    return (
      catalog.markets.find(
        (m) => m.name.toLowerCase() === lower || m.id.toLowerCase() === lower,
      ) || null
    );
  }, [catalog, selectedMarketName]);

  if (loading && !catalog) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white/80 p-5 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
        Loading complete 220-market football catalog...
      </div>
    );
  }

  if (errorMsg) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
        {errorMsg}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header & Search Controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <h2 className="font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white sm:text-base">
              Complete Football Market Catalog
            </h2>
            <span className="font-mono text-xs font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
              {totalMarkets} markets · 7 categories
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Search or select any market. Markets lacking granular player or event telemetry enforce strict{' '}
            <span className="font-mono font-semibold text-amber-700 dark:text-amber-300">
              ⛔ NOT PREDICTABLE
            </span>{' '}
            gating.
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search markets by name, player prop, or stat"
            placeholder="Search e.g. Double Chance, Saves, 1UP..."
            className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-slate-900"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear market search"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Match Quick-Tester Bar (when used in standalone Markets view) */}
      {showMatchQuickTester && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-xs dark:border-slate-800 dark:bg-slate-900/50">
          <span className="font-semibold text-slate-700 dark:text-slate-300">Target Fixture:</span>
          <input
            type="text"
            value={testHome}
            onChange={(e) => setTestHome(e.target.value)}
            aria-label="Target home team"
            placeholder="Home team (e.g. Lorient)"
            className="h-8 w-36 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
          />
          <span className="font-mono text-[11px] font-bold text-slate-400">vs</span>
          <input
            type="text"
            value={testAway}
            onChange={(e) => setTestAway(e.target.value)}
            aria-label="Target away team"
            placeholder="Away team (e.g. Lille)"
            className="h-8 w-36 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
          />
          {selectedMarketObj && onAnalyzeInChat && (
            <button
              type="button"
              onClick={() => onAnalyzeInChat(selectedMarketObj, testHome.trim(), testAway.trim())}
              disabled={!testHome.trim() || !testAway.trim()}
              className="ml-auto inline-flex min-h-[32px] items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              Evaluate &ldquo;{selectedMarketObj.name}&rdquo; in Chat
            </button>
          )}
        </div>
      )}

      {/* Active Target Market Selection Strip */}
      {selectedMarketObj && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs dark:border-emerald-800/80 dark:bg-emerald-950/40">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-semibold text-emerald-950 dark:text-emerald-200">
              Selected Market: {selectedMarketObj.name}
            </span>
            <span className="text-[11px] text-emerald-800/80 dark:text-emerald-300/80">
              · {selectedMarketObj.categoryName}
            </span>
            {selectedMarketObj.requiresGranularFeed && (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                Granular feed gated (⛔ NOT PREDICTABLE if absent)
              </span>
            )}
          </div>
          {onClearSelection && (
            <button
              type="button"
              onClick={onClearSelection}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold text-emerald-900 hover:bg-emerald-100 dark:text-emerald-200 dark:hover:bg-emerald-900/60"
            >
              Clear
            </button>
          )}
        </div>
      )}

      {/* Horizontal Category Filter Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => {
            setActiveCategory('all');
            onSelectCategory?.('all');
          }}
          className={`min-h-[34px] rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 tabular-nums ${
            activeCategory === 'all'
              ? 'border-emerald-600 bg-emerald-600 text-white'
              : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          All ({totalMarkets})
        </button>

        {categories.map((cat) => {
          const isActive = activeCategory === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => {
                setActiveCategory(cat.id);
                onSelectCategory?.(cat.id);
              }}
              className={`min-h-[34px] rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 tabular-nums ${
                isActive
                  ? 'border-emerald-600 bg-emerald-600 text-white'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              {cat.shortName} ({cat.count})
            </button>
          );
        })}
      </div>

      {/* Results Count + Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
        <span className="font-mono tabular-nums">
          Showing {filteredTotal} of {totalMarkets} registered markets
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <Database className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            Matrix / Historical Log Ready
          </span>
          <span className="inline-flex items-center gap-1">
            <ShieldAlert className="h-3 w-3 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            Requires Live Event / Player Feed
          </span>
        </div>
      </div>

      {/* Grouped Market Pills Grid */}
      {filteredGrouped.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-6 text-center text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
          No markets matched &ldquo;{searchQuery}&rdquo;. Try searching for goals, corners, shots, bookings, saves, or halves.
        </div>
      ) : (
        <div
          className={`space-y-4 ${
            compact ? 'max-h-[380px] overflow-y-auto pr-1' : ''
          }`}
        >
          {filteredGrouped.map((grp) => (
            <section
              key={grp.id}
              className="rounded-xl border border-slate-200 bg-white/70 p-3.5 space-y-2.5 dark:border-slate-800 dark:bg-slate-900/40"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2 dark:border-slate-800">
                <div>
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                    {grp.name}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {grp.description}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono text-[11px] font-semibold text-slate-500 tabular-nums dark:text-slate-400">
                    {grp.markets.length} markets
                  </span>
                  {onSelectCategory && (
                    <button
                      type="button"
                      onClick={() => onSelectCategory(grp.id)}
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Use Category
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {grp.markets.map((mkt) => {
                  const isSelected =
                    selectedMarketName &&
                    (selectedMarketName.toLowerCase() === mkt.name.toLowerCase() ||
                      selectedMarketName.toLowerCase() === mkt.id.toLowerCase());
                  const isGranular = mkt.requiresGranularFeed;
                  return (
                    <button
                      key={mkt.id}
                      type="button"
                      title={mkt.description}
                      onClick={() => {
                        if (onSelectMarket) {
                          onSelectMarket(mkt);
                        } else if (onAnalyzeInChat) {
                          onAnalyzeInChat(mkt, testHome.trim(), testAway.trim());
                        }
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                        isSelected
                          ? 'border-emerald-600 bg-emerald-600 text-white shadow-xs'
                          : isGranular
                            ? 'border-amber-200/80 bg-amber-50/50 text-slate-800 hover:border-amber-400 hover:bg-amber-50 dark:border-amber-800/60 dark:bg-amber-950/20 dark:text-slate-200 dark:hover:border-amber-600'
                            : 'border-slate-200 bg-slate-50/70 text-slate-800 hover:border-emerald-500 hover:bg-emerald-50/50 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:bg-emerald-950/30'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                          isSelected
                            ? 'bg-white'
                            : isGranular
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                        }`}
                        aria-hidden="true"
                      />
                      <span>{mkt.name}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
