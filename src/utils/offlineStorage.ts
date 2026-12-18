import type {
  AgentMemoryRecord,
  ArchiveAccuracyMetrics,
  CatalogMarketItem,
  ChatMessage,
  EngineLedgerResponse,
  FixtureItem,
  LeagueHistoryCoverageResponse,
  MarketCategoryItem,
  SettlementSchedulerStatus,
  VerifiedArchiveRecord,
  ZmwBankrollSummary,
  ZmwSlipRecord,
} from '../types/chat';

export interface StoredScreenshotDraft {
  previewUrl: string;
  base64Data: string;
  mimeType: string;
  fileName: string;
  byteSize: number;
}

export interface StoredDraftState {
  input: string;
  selectedCatalogMarketName: string | null;
  pendingScreenshot: StoredScreenshotDraft | null;
  pendingScreenshots?: StoredScreenshotDraft[];
  updatedAt: number;
}

export interface StoredArchiveCache {
  records: VerifiedArchiveRecord[];
  accuracy: ArchiveAccuracyMetrics | null;
  scheduler: SettlementSchedulerStatus | null;
  statusFilter: string;
  savedAtCat: string;
}

const DRAFT_KEY = 'apex90_draft_state_v1';
const MESSAGES_KEY = 'apex90_recent_messages_v1';
const ARCHIVE_KEY = 'apex90_archive_cache_v1';
const COVERAGE_KEY = 'apex90_coverage_cache_v1';
const SLATE_KEY = 'apex90_upcoming_slate_v1';
const CATALOG_KEY = 'apex90_markets_catalog_v1';
const ZMW_SLIPS_KEY = 'apex90_zmw_slips_cache_v1';
const LEDGER_KEY = 'apex90_ledger_cache_v1';
const AGENT_MEMORIES_KEY = 'apex90_agent_memories_cache_v1';

const MAX_STORED_SCREENSHOT_BYTES = 1_500_000;
const MAX_STORED_PREVIEW_CHARS = 180_000;
const MAX_STORED_MESSAGES = 12;

function safeReadJson<T>(key: string): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeWriteJson(key: string, value: unknown): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadDraftState(): StoredDraftState | null {
  const parsed = safeReadJson<StoredDraftState>(DRAFT_KEY);
  if (!parsed || typeof parsed !== 'object') return null;
  const legacySingle =
    parsed.pendingScreenshot &&
    typeof parsed.pendingScreenshot === 'object' &&
    typeof parsed.pendingScreenshot.base64Data === 'string'
      ? parsed.pendingScreenshot
      : null;
  const parsedMulti = Array.isArray(parsed.pendingScreenshots)
    ? parsed.pendingScreenshots.filter(
        (item) => item && typeof item === 'object' && typeof item.base64Data === 'string',
      )
    : [];
  const pendingScreenshots = parsedMulti.length > 0 ? parsedMulti : legacySingle ? [legacySingle] : [];
  return {
    input: typeof parsed.input === 'string' ? parsed.input : '',
    selectedCatalogMarketName:
      typeof parsed.selectedCatalogMarketName === 'string' ? parsed.selectedCatalogMarketName : null,
    pendingScreenshot: pendingScreenshots[0] || null,
    pendingScreenshots,
    updatedAt: Number(parsed.updatedAt) || Date.now(),
  };
}

export function saveDraftState(draft: {
  input: string;
  selectedCatalogMarketName: string | null;
  pendingScreenshots: StoredScreenshotDraft[];
}): void {
  const list = Array.isArray(draft.pendingScreenshots) ? draft.pendingScreenshots.slice(0, 4) : [];
  let runningBytes = 0;
  const storable: StoredScreenshotDraft[] = [];
  for (const item of list) {
    if (!item || typeof item.base64Data !== 'string') continue;
    if (runningBytes + item.base64Data.length <= MAX_STORED_SCREENSHOT_BYTES) {
      runningBytes += item.base64Data.length;
      storable.push(item);
    }
  }

  const ok = safeWriteJson(DRAFT_KEY, {
    input: draft.input,
    selectedCatalogMarketName: draft.selectedCatalogMarketName,
    pendingScreenshot: storable[0] || null,
    pendingScreenshots: storable,
    updatedAt: Date.now(),
  });

  if (!ok && storable.length > 0) {
    safeWriteJson(DRAFT_KEY, {
      input: draft.input,
      selectedCatalogMarketName: draft.selectedCatalogMarketName,
      pendingScreenshot: null,
      pendingScreenshots: [],
      updatedAt: Date.now(),
    });
  }
}

export function loadRecentMessages(): ChatMessage[] {
  const parsed = safeReadJson<ChatMessage[]>(MESSAGES_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((msg) => {
    if (
      msg.screenshotReport &&
      (msg.screenshotReport.queueStatus === 'extracting' ||
        msg.screenshotReport.queueStatus === 'running')
    ) {
      return {
        ...msg,
        screenshotReport: {
          ...msg.screenshotReport,
          queueStatus: 'cancelled',
          cancelled: true,
        },
      };
    }
    return msg;
  });
}

export function saveRecentMessages(messages: ChatMessage[]): void {
  if (!Array.isArray(messages) || messages.length === 0) {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(MESSAGES_KEY);
      } catch {
        // ignore
      }
    }
    return;
  }

  const recent = messages.slice(-MAX_STORED_MESSAGES).map((msg) => {
    const previewTooLarge =
      typeof msg.screenshotPreviewUrl === 'string' &&
      msg.screenshotPreviewUrl.length > MAX_STORED_PREVIEW_CHARS;
    return previewTooLarge ? { ...msg, screenshotPreviewUrl: undefined } : msg;
  });

  if (!safeWriteJson(MESSAGES_KEY, recent)) {
    const stripped = recent.slice(-4).map((msg) => ({
      ...msg,
      screenshotPreviewUrl: undefined,
    }));
    safeWriteJson(MESSAGES_KEY, stripped);
  }
}

export function loadArchiveCache(): StoredArchiveCache | null {
  return safeReadJson<StoredArchiveCache>(ARCHIVE_KEY);
}

export function saveArchiveCache(cache: StoredArchiveCache): void {
  safeWriteJson(ARCHIVE_KEY, {
    ...cache,
    records: Array.isArray(cache.records) ? cache.records.slice(0, 50) : [],
  });
}

export function loadCoverageCache(): LeagueHistoryCoverageResponse | null {
  return safeReadJson<LeagueHistoryCoverageResponse>(COVERAGE_KEY);
}

export function saveCoverageCache(coverage: LeagueHistoryCoverageResponse): void {
  safeWriteJson(COVERAGE_KEY, coverage);
}

export function loadUpcomingSlateCache(): FixtureItem[] | null {
  const rows = safeReadJson<FixtureItem[]>(SLATE_KEY);
  return Array.isArray(rows) && rows.length > 0 ? rows : null;
}

export function saveUpcomingSlateCache(fixtures: FixtureItem[]): void {
  if (Array.isArray(fixtures) && fixtures.length > 0) {
    safeWriteJson(SLATE_KEY, fixtures.slice(0, 30));
  }
}

export function loadMarketsCatalogCache():
  | Array<MarketCategoryItem & { markets: CatalogMarketItem[] }>
  | null {
  const groups = safeReadJson<Array<MarketCategoryItem & { markets: CatalogMarketItem[] }>>(
    CATALOG_KEY,
  );
  return Array.isArray(groups) && groups.length > 0 ? groups : null;
}

export function saveMarketsCatalogCache(
  groups: Array<MarketCategoryItem & { markets: CatalogMarketItem[] }>,
): void {
  if (Array.isArray(groups) && groups.length > 0) {
    safeWriteJson(CATALOG_KEY, groups);
  }
}

export interface StoredZmwSlipsCache {
  slips: ZmwSlipRecord[];
  summary: ZmwBankrollSummary | null;
}

export function loadZmwSlipsCache(): StoredZmwSlipsCache | null {
  return safeReadJson<StoredZmwSlipsCache>(ZMW_SLIPS_KEY);
}

export function saveZmwSlipsCache(cache: StoredZmwSlipsCache): void {
  safeWriteJson(ZMW_SLIPS_KEY, {
    slips: Array.isArray(cache.slips) ? cache.slips.slice(0, 40) : [],
    summary: cache.summary || null,
  });
}

export function loadLedgerCache(): EngineLedgerResponse | null {
  return safeReadJson<EngineLedgerResponse>(LEDGER_KEY);
}

export function saveLedgerCache(data: EngineLedgerResponse): void {
  safeWriteJson(LEDGER_KEY, {
    ...data,
    rows: Array.isArray(data.rows) ? data.rows.slice(0, 60) : [],
  });
}

export function loadAgentMemoriesCache(): AgentMemoryRecord[] {
  const rows = safeReadJson<AgentMemoryRecord[]>(AGENT_MEMORIES_KEY);
  return Array.isArray(rows) ? rows : [];
}

export function saveAgentMemoriesCache(memories: AgentMemoryRecord[]): void {
  safeWriteJson(AGENT_MEMORIES_KEY, Array.isArray(memories) ? memories.slice(0, 200) : []);
}

