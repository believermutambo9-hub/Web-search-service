import { useCallback, useEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent } from 'react';
import {
  Activity,
  Archive,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  BarChart3,
  Bookmark,
  BrainCircuit,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  FileSpreadsheet,
  ImagePlus,
  Layers,
  LayoutGrid,
  LogOut,
  Mic,
  MicOff,
  Moon,
  Network,
  Newspaper,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Trophy,
  Upload,
  UserCheck,
  Wallet,
  X,
} from 'lucide-react';
import { ApexBackgroundStage } from './components/ApexBackgroundStage';
import { ArchiveHubView } from './components/ArchiveHubView';
import { BetSlipView } from './components/BetSlipView';
import { ContractDocsView } from './components/ContractDocsView';
import { CortexisBrainView } from './components/CortexisBrainView';
import { EvidenceInspectorPanel } from './components/EvidenceInspectorPanel';
import { LedgerDashboardView } from './components/LedgerDashboardView';
import { LiveNewsView } from './components/LiveNewsView';
import { LiveTrackerView } from './components/LiveTrackerView';
import { MarkdownWithCitations } from './components/MarkdownWithCitations';
import { MarketCatalogBrowser } from './components/MarketCatalogBrowser';
import { PredictionCard } from './components/PredictionCard';
import { PWAInstallBanner, PWAInstallHeaderButton, PWAOfflineBanner } from './components/PWAInstallBanner';
import { PWAUpdateBanner } from './components/PWAUpdateBanner';
import { ScreenshotResultCard } from './components/ScreenshotResultCard';
import { SearchTesterView } from './components/SearchTesterView';
import { SettlementAlertToast } from './components/SettlementAlertToast';
import { SmartMatchView } from './components/SmartMatchView';
import { SourceCards } from './components/SourceCards';
import { Apex90Workspace } from './components/Apex90Workspace';
import { UniversalSlipDrawer } from './components/UniversalSlipDrawer';
import { SplitTerminalDashboard } from './components/SplitTerminalDashboard';
import { TeamCrest } from './components/TeamCrest';
import { WorkspaceHubView } from './components/WorkspaceHubView';
import { useAuth } from './contexts/AuthContext';
import {
  ensureUserProfile,
  subscribeUserSavedPredictions,
  syncSavedPredictionToFirestore,
  type FirestoreSavedPrediction,
} from './services/firestoreSync';
import type {
  CatalogMarketItem,
  ChatMessage,
  ExtractedScreenshotFixture,
  FixtureItem,
  LeagueStandingsResponse,
  MarketCategoryItem,
  MarketsCatalogResponse,
  PredictionCardData,
  ResearchSearchPreset,
  SavedPredictionRecord,
  ScreenshotFixtureGateResult,
  ScreenshotPredictResponse,
  ScreenshotQueueItem,
  ScreenshotQueueSummary,
  ScreenshotType,
  SearchServiceStatusResponse,
  StagedZmwLeg,
} from './types/chat';
import {
  loadDraftState,
  loadMarketsCatalogCache,
  loadRecentMessages,
  loadUpcomingSlateCache,
  saveDraftState,
  saveMarketsCatalogCache,
  saveRecentMessages,
  saveUpcomingSlateCache,
} from './utils/offlineStorage';
import { formatZambiaRelativeKickoff } from './utils/zambiaTime';

type WorkspaceTab =
  | 'chat'
  | 'slips'
  | 'live'
  | 'archive'
  | 'markets'
  | 'terminal'
  | 'smart-match'
  | 'ledger'
  | 'tester'
  | 'news'
  | 'brain'
  | 'contract'
  | 'workspace';
type ToolsDrawerSection = 'workspace' | 'companion' | 'filters';
type RailView = 'standings' | 'saved' | 'trace';

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: BrowserSpeechRecognitionAlternative;
}

interface BrowserSpeechRecognitionEvent {
  results: {
    length: number;
    [index: number]: BrowserSpeechRecognitionResult;
  };
}

interface BrowserSpeechRecognitionErrorEvent {
  error: string;
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

const LEAGUE_OPTIONS = [
  'Auto-Detect',
  'Zambia Super League',
  'Premier League',
  'UEFA Champions League',
  'La Liga',
  'Serie A',
  'Bundesliga',
  'Ligue 1',
  'UEFA Europa League',
  'CAF Champions League',
];

const SEARCH_PRESET_OPTIONS: { id: ResearchSearchPreset; label: string }[] = [
  { id: 'all', label: 'All Web' },
  { id: 'academic', label: 'Academic/Research' },
  { id: 'news', label: 'Live News' },
  { id: 'code', label: 'Code/Docs' },
  { id: 'stats', label: 'Data/Stats' },
];

const RECENCY_FILTER_OPTIONS = [
  { value: '', label: 'Anytime' },
  { value: 'day', label: '24h' },
  { value: 'week', label: '7d' },
  { value: 'month', label: '30d' },
];

const WORKSPACE_VIEWS: {
  id: WorkspaceTab;
  label: string;
  description: string;
  icon: typeof Sparkles;
  devOnly?: boolean;
}[] = [
  { id: 'chat', label: 'Predict', description: 'Screenshot & single-match 4-check AI', icon: Sparkles },
  { id: 'slips', label: 'Slips & ZMW', description: '5/10-game slips & ZMW bankroll ROI', icon: Layers },
  { id: 'live', label: 'Live Tracker', description: 'In-play scores, stats & watch links', icon: Activity },
  { id: 'terminal', label: 'Split Terminal', description: 'Live SSE validation & edge engine', icon: Terminal },
  { id: 'archive', label: 'Archive & History', description: 'Verified picks, calibration & league data', icon: Archive },
  { id: 'workspace', label: 'Tasks & Sheets', description: 'Google Tasks checklists & Sheets sync', icon: FileSpreadsheet },
  { id: 'markets', label: 'Markets (220)', description: 'Browse all 7 market categories', icon: LayoutGrid, devOnly: true },
  { id: 'tester', label: 'Live Slate', description: 'Matchday fixtures & search', icon: Calendar, devOnly: true },
  { id: 'news', label: 'Football News', description: 'Injuries, lineups & news', icon: Newspaper, devOnly: true },
  { id: 'smart-match', label: 'Smart Match', description: 'Semantic text, image & audio match', icon: Network, devOnly: true },
  { id: 'ledger', label: 'Calibration Ledger', description: 'Direct engine calibration view', icon: BarChart3, devOnly: true },
  { id: 'brain', label: 'Brain Lab', description: 'Cortexis quantitative models', icon: BrainCircuit, devOnly: true },
  { id: 'contract', label: 'API & Tools', description: 'Tool contracts & status', icon: Code2, devOnly: true },
];

const PRIMARY_NAV_TABS: Array<{ id: 'chat' | 'slips' | 'live' | 'terminal' | 'archive' | 'workspace'; label: string; icon: typeof Sparkles }> = [
  { id: 'chat', label: 'Predict', icon: Sparkles },
  { id: 'slips', label: 'Slips', icon: Layers },
  { id: 'live', label: 'Live', icon: Activity },
  { id: 'terminal', label: 'Terminal', icon: Terminal },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'workspace', label: 'Workspace', icon: FileSpreadsheet },
];

function loadInitialStagedZmwLegs(): StagedZmwLeg[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem('apex90_staged_zmw_legs');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StagedZmwLeg[]) : [];
  } catch {
    return [];
  }
}

function predictionCardToStagedLeg(card: PredictionCardData): StagedZmwLeg | null {
  if (card.predictable === false || card.isCompleteCheck === false || card.decision === 'NO PICK') {
    return null;
  }
  const outcome = card.singleOutcome || card.selectedOutcome;
  const selection = String(outcome?.selection || card.picks?.primary?.value || '').trim();
  const market = String(outcome?.market || card.picks?.primary?.label || 'Match Market').trim();
  if (!selection || selection.toUpperCase().includes('NOT PREDICTABLE')) {
    return null;
  }
  const confMatch = String(card.picks?.primary?.confidence || '').match(/(\d+(?:\.\d+)?)/);
  const certainty = Math.max(
    1,
    Math.min(
      99,
      Number(outcome?.confidence ?? card.certaintyScore ?? (confMatch ? Number(confMatch[1]) : 75)) || 75,
    ),
  );
  const fairOdds = Number(outcome?.fairOdds);
  const odds =
    Number.isFinite(fairOdds) && fairOdds > 1.01
      ? Number(fairOdds.toFixed(2))
      : Number((100 / Math.max(10, Math.min(95, certainty))).toFixed(2));
  const homeTeam = card.homeTeam?.name || 'Home';
  const awayTeam = card.awayTeam?.name || 'Away';
  return {
    id: `card-${homeTeam}-${awayTeam}-${market}-${selection}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '_'),
    homeTeam,
    awayTeam,
    competition: card.competition || 'Football',
    matchDateCat: card.kickoff || '',
    market,
    selection,
    certaintyScore: Math.round(certainty),
    odds,
    source: 'prediction_card',
  };
}

function formatFixtureKickoff(utcDate: string, status?: string, score?: string | null): string {
  return formatZambiaRelativeKickoff(utcDate, status, score);
}

type FixtureStatusBucket = 'LIVE' | 'SCHEDULED' | 'FINISHED' | 'POSTPONED';

function classifyFixtureStatus(status?: string): FixtureStatusBucket {
  const up = String(status || '').trim().toUpperCase();
  if (['LIVE', 'IN_PLAY', '1H', '2H', 'HT', 'ET', 'BT', 'P', 'PAUSED'].includes(up)) {
    return 'LIVE';
  }
  if (['FT', 'AET', 'PEN', 'PEN_FT', 'FINISHED', 'AWARDED', 'AWD', 'WO'].includes(up)) {
    return 'FINISHED';
  }
  if (['PST', 'POST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED', 'POSTPONED_OR_VOID'].includes(up)) {
    return 'POSTPONED';
  }
  return 'SCHEDULED';
}

const STATUS_SORT_PRIORITY: Record<FixtureStatusBucket, number> = {
  LIVE: 0,
  SCHEDULED: 1,
  FINISHED: 2,
  POSTPONED: 3,
};

async function parseApiResponse<T>(res: Response, fallbackMessage: string): Promise<T> {
  const rawText = await res.text();
  let parsed: (T & { error?: string }) | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as T & { error?: string }) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      throw new Error(parsed.error);
    }
    if (res.status === 503) {
      throw new Error('Prediction service temporarily unavailable (HTTP 503). Please retry in a few seconds.');
    }
    if (res.status === 502 || res.status === 504) {
      throw new Error('Prediction server timed out while fetching live match data. Please retry.');
    }
    throw new Error(`${fallbackMessage} (HTTP ${res.status})`);
  }
  if (!parsed) {
    throw new Error(fallbackMessage);
  }
  return parsed;
}

const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
const ALLOWED_SCREENSHOT_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
]);

interface PendingScreenshotAttachment {
  previewUrl: string;
  base64Data: string;
  mimeType: string;
  fileName: string;
  byteSize: number;
}

interface HealthChecksResponse {
  ok: boolean;
  allHealthy: boolean;
  predictionReady: boolean;
  checkedAtCat?: string;
  checks?: Record<
    string,
    {
      ok: boolean;
      status: string;
      detail?: string;
      provider?: string;
    }
  >;
}

function normalizeClientScreenshotMime(file: File): string {
  const rawType = String(file.type || '').trim().toLowerCase().split(';')[0];
  if (rawType === 'image/jpg') return 'image/jpeg';
  if (rawType === 'image/heif') return 'image/heic';
  if (ALLOWED_SCREENSHOT_MIMES.has(rawType)) return rawType;
  const name = String(file.name || '').trim().toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.heic') || name.endsWith('.heif')) return 'image/heic';
  return '';
}

function optimizeLargeImageForOcr(
  rawDataUrl: string,
  mimeType: string,
  originalBytes: number,
): Promise<{ dataUrl: string; base64Data: string; mimeType: string; byteSize: number }> {
  const fallback = () => {
    const commaIdx = rawDataUrl.indexOf(',');
    const base64Data = commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl;
    return {
      dataUrl: rawDataUrl.startsWith('data:image/') ? rawDataUrl : `data:${mimeType};base64,${base64Data}`,
      base64Data,
      mimeType,
      byteSize: originalBytes,
    };
  };

  if (
    originalBytes < 1024 * 1024 ||
    mimeType === 'image/heic' ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return Promise.resolve(fallback());
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxEdge = 1600;
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h || (Math.max(w, h) <= maxEdge && originalBytes < 2 * 1024 * 1024)) {
          resolve(fallback());
          return;
        }
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(fallback());
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const compressed = canvas.toDataURL('image/jpeg', 0.88);
        const commaIdx = compressed.indexOf(',');
        const b64 = commaIdx >= 0 ? compressed.slice(commaIdx + 1) : '';
        const approxBytes = Math.round((b64.length * 3) / 4);
        if (b64 && approxBytes > 0 && approxBytes < originalBytes) {
          resolve({
            dataUrl: compressed,
            base64Data: b64,
            mimeType: 'image/jpeg',
            byteSize: approxBytes,
          });
          return;
        }
      } catch {
        // Fall through to original image bytes
      }
      resolve(fallback());
    };
    img.onerror = () => resolve(fallback());
    img.src = rawDataUrl;
  });
}

function readScreenshotFile(file: File): Promise<PendingScreenshotAttachment> {
  return new Promise((resolve, reject) => {
    const mimeType = normalizeClientScreenshotMime(file);
    if (!mimeType) {
      reject(new Error('Unsupported image format. Upload PNG, JPEG, WEBP, or HEIC up to 10 MB.'));
      return;
    }
    if (file.size <= 0) {
      reject(new Error('Selected screenshot file is empty.'));
      return;
    }
    if (file.size > MAX_SCREENSHOT_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
      reject(new Error(`Screenshot is ${sizeMb} MB, exceeding the 10 MB limit.`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read screenshot file from device.'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (!result || commaIdx === -1) {
        reject(new Error('Unable to decode screenshot base64 payload.'));
        return;
      }
      void optimizeLargeImageForOcr(result, mimeType, file.size).then((opt) => {
        resolve({
          previewUrl: opt.dataUrl,
          base64Data: opt.base64Data,
          mimeType: opt.mimeType,
          fileName: file.name || `screenshot-${Date.now()}.${opt.mimeType.split('/')[1] || 'png'}`,
          byteSize: opt.byteSize,
        });
      });
    };
    reader.readAsDataURL(file);
  });
}

export default function App() {
  const initialDraft = loadDraftState();
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chat');
  const [toolsOpen, setToolsOpen] = useState(false);
  const [drawerSection, setDrawerSection] = useState<ToolsDrawerSection>('workspace');

  const [messages, setMessages] = useState<ChatMessage[]>(() => loadRecentMessages());
  const [input, setInput] = useState(() => initialDraft?.input || '');

  // Structured Match Predictor form state (housed inside Tools drawer)
  const [homeInput, setHomeInput] = useState('Arsenal');
  const [awayInput, setAwayInput] = useState('Chelsea');
  const [leagueInput, setLeagueInput] = useState('Premier League');
  const [selectedCatalogMarketName, setSelectedCatalogMarketName] = useState<string | null>(
    () => initialDraft?.selectedCatalogMarketName || null,
  );
  const [catalogGroups, setCatalogGroups] = useState<
    Array<MarketCategoryItem & { markets: CatalogMarketItem[] }>
  >(() => loadMarketsCatalogCache() || []);

  // Upcoming Games & Live Stream slate
  const [slateFixtures, setSlateFixtures] = useState<FixtureItem[]>(
    () => loadUpcomingSlateCache() || [],
  );
  const [liveFixtures, setLiveFixtures] = useState<FixtureItem[]>([]);
  const [slateLoading, setSlateLoading] = useState(true);
  const [slateStatus, setSlateStatus] = useState<'OK' | 'UNVERIFIED' | 'NO_DATA' | null>(null);
  const [slateFilter, setSlateFilter] = useState<string>('sort:kickoff');

  const [chatSessionId, setChatSessionId] = useState<string>(
    () => `apex90-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  // Engine & Search Filter controls (housed inside Tools drawer)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'dark';
    return window.localStorage.getItem('pitchiq_theme') === 'light' ? 'light' : 'dark';
  });
  const [chatMode, setChatMode] = useState<'auto' | 'general' | 'football'>('auto');
  const [searchPreset, setSearchPreset] = useState<ResearchSearchPreset>('all');
  const [timeRange, setTimeRange] = useState<string>('');
  const [includeDomainsInput, setIncludeDomainsInput] = useState('');
  const [excludeDomainsInput, setExcludeDomainsInput] = useState('');
  const [provider, setProvider] = useState<string>('auto');
  const [deepSearchMode, setDeepSearchMode] = useState<'auto' | 'always' | 'fast'>('auto');
  const [bypassCache, setBypassCache] = useState(false);

  const [sending, setSending] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [railView, setRailView] = useState<RailView>('standings');
  const [evidenceTab, setEvidenceTab] = useState<'overview' | 'trace' | 'json'>('overview');
  const [copiedJson, setCopiedJson] = useState(false);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [hoveredCitation, setHoveredCitation] = useState<number | null>(null);
  const [status, setStatus] = useState<SearchServiceStatusResponse | null>(null);
  const [standingsByMsgId, setStandingsByMsgId] = useState<Record<string, LeagueStandingsResponse>>({});
  const [standingsLoading, setStandingsLoading] = useState(false);
  const [standingsError, setStandingsError] = useState<string | null>(null);
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [savedPredictions, setSavedPredictions] = useState<SavedPredictionRecord[]>([]);
  const [savedLoading, setSavedLoading] = useState(false);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [savingMsgId, setSavingMsgId] = useState<string | null>(null);
  const [savedMsgIds, setSavedMsgIds] = useState<Record<string, boolean>>({});

  const { user, loading: authLoading, authError, signInWithGoogle, logout, getIdToken } = useAuth();
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const queryInputRef = useRef<HTMLTextAreaElement | null>(null);

  const [voiceSupported] = useState<boolean>(() => Boolean(getSpeechRecognitionConstructor()));
  const [isListening, setIsListening] = useState(false);
  const [voiceInterim, setVoiceInterim] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const baseInputBeforeVoiceRef = useRef('');

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pendingScreenshot, setPendingScreenshot] = useState<PendingScreenshotAttachment | null>(
    () => initialDraft?.pendingScreenshot || null,
  );
  const [isDraggingScreenshot, setIsDraggingScreenshot] = useState(false);
  const [screenshotStreaming, setScreenshotStreaming] = useState(false);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [healthData, setHealthData] = useState<HealthChecksResponse | null>(null);
  const screenshotInputRef = useRef<HTMLInputElement | null>(null);
  const screenshotAbortRef = useRef<AbortController | null>(null);
  const activeScreenshotMsgIdRef = useRef<string | null>(null);

  const [firestoreSavedCount, setFirestoreSavedCount] = useState<number | null>(null);
  const [stagedZmwLegs, setStagedZmwLegs] = useState<StagedZmwLeg[]>(() => loadInitialStagedZmwLegs());
  const [slipSwapPool, setSlipSwapPool] = useState<import('./types/chat').BetSlipLeg[]>([]);
  const [showDevTools, setShowDevTools] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('apex90_show_dev_tools') === 'true';
  });

  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('apex90_staged_zmw_legs', JSON.stringify(stagedZmwLegs));
      } catch {
        // Ignore storage limits
      }
    }
  }, [stagedZmwLegs]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('apex90_show_dev_tools', showDevTools ? 'true' : 'false');
    }
  }, [showDevTools]);

  const handleAddToZmwSlip = useCallback((incomingLegs: StagedZmwLeg[]) => {
    if (!Array.isArray(incomingLegs) || incomingLegs.length === 0) return;
    setStagedZmwLegs((prev) => {
      const merged = [...prev];
      const seen = new Set(
        merged.map(
          (l) =>
            `${l.homeTeam.toLowerCase()}::${l.awayTeam.toLowerCase()}::${l.market.toLowerCase()}::${l.selection.toLowerCase()}`,
        ),
      );
      for (const leg of incomingLegs) {
        const key = `${leg.homeTeam.toLowerCase()}::${leg.awayTeam.toLowerCase()}::${leg.market.toLowerCase()}::${leg.selection.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(leg);
        }
      }
      return merged;
    });
    setActiveTab('slips');
  }, []);

  useEffect(() => {
    saveDraftState({
      input,
      selectedCatalogMarketName,
      pendingScreenshots: pendingScreenshot ? [pendingScreenshot] : [],
    });
  }, [input, pendingScreenshot, selectedCatalogMarketName]);

  useEffect(() => {
    saveRecentMessages(messages);
  }, [messages]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('pitchiq_theme', theme);
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }
  }, [theme]);

  const fetchSavedPredictions = useCallback(async () => {
    if (!user) {
      setSavedPredictions([]);
      return;
    }
    setSavedLoading(true);
    setSavedError(null);
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch('/api/predictions/saved', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseApiResponse<{ predictions?: SavedPredictionRecord[] }>(
        res,
        'Failed to load saved predictions.',
      );
      setSavedPredictions(Array.isArray(data.predictions) ? data.predictions : []);
    } catch (err) {
      setSavedError(err instanceof Error ? err.message : 'Unable to load saved predictions.');
    } finally {
      setSavedLoading(false);
    }
  }, [getIdToken, user]);

  useEffect(() => {
    if (user) {
      void fetchSavedPredictions();
    } else {
      setSavedPredictions([]);
      setFirestoreSavedCount(null);
    }
  }, [user, fetchSavedPredictions]);

  useEffect(() => {
    if (authLoading || !user?.uid || !user.emailVerified) return;
    void ensureUserProfile({
      uid: user.uid,
      displayName: user.displayName,
      preferredTheme: theme,
      preferredPreset: searchPreset,
    }).catch((err) => {
      console.warn('Firestore profile sync skipped:', err);
    });
  }, [authLoading, searchPreset, theme, user?.displayName, user?.emailVerified, user?.uid]);

  useEffect(() => {
    if (authLoading || !user?.uid || !user.emailVerified) return;
    const unsubscribe = subscribeUserSavedPredictions(
      user.uid,
      (rows: FirestoreSavedPrediction[]) => {
        setFirestoreSavedCount(rows.length);
      },
    );
    return unsubscribe;
  }, [authLoading, user?.emailVerified, user?.uid]);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/search/status');
      if (res.ok) {
        const data = (await res.json()) as SearchServiceStatusResponse;
        setStatus(data);
      }
    } catch {
      // Non-blocking status check
    }
  }, []);

  const loadUpcomingFixtures = useCallback(async (forceRefresh = false) => {
    setSlateLoading(true);
    try {
      const res = await fetch(
        `/api/football/upcoming?limit=24${forceRefresh ? '&refresh=true' : ''}`,
      );
      if (res.ok) {
        const data = (await res.json()) as {
          ok?: boolean;
          status?: 'OK' | 'UNVERIFIED' | 'NO_DATA';
          fixtures?: FixtureItem[];
        };
        const rows = Array.isArray(data.fixtures) ? data.fixtures : [];
        if (rows.length > 0) {
          setSlateFixtures(rows);
          setSlateStatus(data.status || 'OK');
          saveUpcomingSlateCache(rows);
          return;
        }
        setSlateFixtures([]);
        setSlateStatus(data.status || 'NO_DATA');
        return;
      }
      setSlateFixtures((prev) => prev);
      setSlateStatus((prev) => (prev === 'OK' ? 'UNVERIFIED' : 'NO_DATA'));
    } catch {
      setSlateFixtures((prev) => prev);
      setSlateStatus((prev) => (prev === 'OK' ? 'UNVERIFIED' : 'NO_DATA'));
    } finally {
      setSlateLoading(false);
    }
  }, []);

  const loadMarketCatalogOptions = useCallback(async () => {
    try {
      const res = await fetch('/api/markets');
      if (!res.ok) return;
      const data = (await res.json()) as MarketsCatalogResponse;
      if (Array.isArray(data.grouped) && data.grouped.length > 0) {
        setCatalogGroups(data.grouped);
        saveMarketsCatalogCache(data.grouped);
      }
    } catch {
      // Non-blocking catalog options preload
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void loadUpcomingFixtures(false);
    void loadMarketCatalogOptions();
  }, [refreshStatus, loadUpcomingFixtures, loadMarketCatalogOptions]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/live/stream');
    es.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as {
          matches?: Array<{
            competition?: string;
            date?: string;
            status?: string;
            isLive?: boolean;
            elapsedMinute?: number | null;
            homeTeam?: string;
            awayTeam?: string;
            score?: { home?: number; away?: number };
          }>;
        };
        if (!Array.isArray(payload.matches)) return;
        const mapped: FixtureItem[] = payload.matches
          .filter((m) => m.isLive && m.homeTeam && m.awayTeam)
          .map((m) => {
            const minBadge =
              m.elapsedMinute !== null && m.elapsedMinute !== undefined
                ? ` (${m.elapsedMinute}')`
                : '';
            return {
              competition: m.competition || 'Live Match',
              utcDate: m.date || '',
              status: 'LIVE',
              homeTeam: m.homeTeam!,
              awayTeam: m.awayTeam!,
              score: `${m.score?.home ?? 0}-${m.score?.away ?? 0}${minBadge}`,
              provider: 'live-tracker',
            };
          });
        setLiveFixtures(mapped);
      } catch {
        // Ignore malformed SSE payload
      }
    };
    return () => {
      es.close();
    };
  }, []);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      screenshotAbortRef.current?.abort();
      screenshotAbortRef.current = null;
    };
  }, []);

  const stopVoiceInput = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        recognitionRef.current.abort();
      }
      recognitionRef.current = null;
    }
    setIsListening(false);
    setVoiceInterim('');
  }, []);

  useEffect(() => {
    function handleGlobalKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const tagName = target?.tagName || '';
      const isEditable =
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (e.key === '/' && !isEditable && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setToolsOpen(false);
        if (activeTab !== 'chat') {
          setActiveTab('chat');
        }
        setTimeout(() => {
          queryInputRef.current?.focus();
        }, 0);
        return;
      }

      if (e.key === 'Escape') {
        if (isListening) stopVoiceInput();
        if (toolsOpen) setToolsOpen(false);
        if (voiceError) setVoiceError(null);
        if (errorBanner) setErrorBanner(null);
        if (document.activeElement === queryInputRef.current) {
          if (input.trim()) {
            setInput('');
          } else {
            queryInputRef.current?.blur();
          }
        }
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [activeTab, errorBanner, input, isListening, stopVoiceInput, toolsOpen, voiceError]);

  const toggleVoiceInput = useCallback(() => {
    setVoiceError(null);
    if (isListening) {
      stopVoiceInput();
      return;
    }

    const SpeechRec = getSpeechRecognitionConstructor();
    if (!SpeechRec) {
      setVoiceError('Voice Input is not supported in this browser. Try Chrome, Edge, or Safari.');
      return;
    }

    try {
      const recognition = new SpeechRec();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang =
        typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
      baseInputBeforeVoiceRef.current = input.trim();

      recognition.onstart = () => {
        setIsListening(true);
        setVoiceError(null);
        setVoiceInterim('');
      };

      recognition.onresult = (event) => {
        const finalSegments: string[] = [];
        const interimSegments: string[] = [];
        for (let i = 0; i < event.results.length; i += 1) {
          const result = event.results[i];
          const transcript = result?.[0]?.transcript?.trim();
          if (!transcript) continue;
          if (result.isFinal) {
            finalSegments.push(transcript);
          } else {
            interimSegments.push(transcript);
          }
        }
        const finalText = finalSegments.join(' ').trim();
        const interimText = interimSegments.join(' ').trim();
        const combined = [baseInputBeforeVoiceRef.current, finalText, interimText]
          .filter(Boolean)
          .join(' ');
        setInput(combined);
        setVoiceInterim(interimText);
      };

      recognition.onerror = (event) => {
        if (event.error === 'aborted') return;
        const msgMap: Record<string, string> = {
          'not-allowed': 'Microphone permission denied. Enable mic access in browser settings.',
          'service-not-allowed': 'Voice recognition is blocked by browser privacy settings.',
          'no-speech': 'No speech detected. Click Voice Input and speak your fixture request.',
          'audio-capture': 'No microphone detected on this device.',
          network: 'Voice recognition requires an active network connection.',
        };
        setVoiceError(msgMap[event.error] || `Voice input error (${event.error}).`);
        setIsListening(false);
        setVoiceInterim('');
      };

      recognition.onend = () => {
        setIsListening(false);
        setVoiceInterim('');
        recognitionRef.current = null;
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      setVoiceError('Unable to start Voice Input. Check microphone permissions and retry.');
      setIsListening(false);
      recognitionRef.current = null;
    }
  }, [input, isListening, stopVoiceInput]);

  const inspectedMessage =
    messages.find((m) => m.id === selectedMessageId) ??
    [...messages].reverse().find((m) => m.role === 'model') ??
    null;

  const extractMatchContextParams = useCallback((msg: ChatMessage | null) => {
    if (!msg) return { league: '', homeTeam: '', awayTeam: '' };
    const comp = msg.matchContext?.competition || msg.predictionCard?.competition;
    const toolMatchArgs = msg.toolTrace?.find((t) => t.tool === 'get_football_match_data')?.args;
    const argLeague = typeof toolMatchArgs?.league === 'string' ? toolMatchArgs.league.trim() : '';
    const league =
      comp && comp.toLowerCase() !== 'unspecified competition' ? comp : argLeague;
    const homeTeam =
      msg.matchContext?.homeTeam ||
      msg.predictionCard?.homeTeam.name ||
      (typeof toolMatchArgs?.home_team === 'string' ? toolMatchArgs.home_team.trim() : '');
    const awayTeam =
      msg.matchContext?.awayTeam ||
      msg.predictionCard?.awayTeam.name ||
      (typeof toolMatchArgs?.away_team === 'string' ? toolMatchArgs.away_team.trim() : '');
    return { league, homeTeam, awayTeam };
  }, []);

  const fetchStandingsForMessage = useCallback(
    async (msg: ChatMessage, forceRefresh = false) => {
      const { league, homeTeam, awayTeam } = extractMatchContextParams(msg);
      if (!league && !homeTeam && !awayTeam) {
        return;
      }
      if (!forceRefresh && standingsByMsgId[msg.id]) {
        return;
      }

      setStandingsLoading(true);
      setStandingsError(null);
      try {
        const res = await fetch('/api/football/standings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            league,
            homeTeam,
            awayTeam,
            bypassCache: forceRefresh,
          }),
        });
        const data = await parseApiResponse<LeagueStandingsResponse>(
          res,
          'Failed to load league standings.',
        );
        setStandingsByMsgId((prev) => ({ ...prev, [msg.id]: data }));
        await refreshStatus();
      } catch (err) {
        setStandingsError(err instanceof Error ? err.message : 'Unable to load league standings.');
      } finally {
        setStandingsLoading(false);
      }
    },
    [extractMatchContextParams, refreshStatus, standingsByMsgId],
  );

  useEffect(() => {
    if (toolsOpen && drawerSection === 'companion' && railView === 'standings' && inspectedMessage) {
      void fetchStandingsForMessage(inspectedMessage);
    }
  }, [toolsOpen, drawerSection, railView, inspectedMessage, fetchStandingsForMessage]);

  async function sendMessage(
    overrideText?: string,
    overrideOptions?: {
      mode?: 'auto' | 'general' | 'football';
      searchPreset?: ResearchSearchPreset;
      topic?: string;
      timeRange?: string;
      homeTeam?: string;
      awayTeam?: string;
      competition?: string;
      targetMarket?: string | null;
    },
  ) {
    const trimmed = (overrideText ?? input).trim();
    if (!trimmed || sending) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorBanner(
        'Offline mode: live 4-Check predictions require an active internet connection. Your staged fixture text and market choice have been saved.',
      );
      return;
    }

    if (isListening) {
      stopVoiceInput();
    }
    setErrorBanner(null);
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: trimmed,
      createdAt: Date.now(),
    };

    const nextHistory = messages.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    const rawTarget =
      overrideOptions && 'targetMarket' in overrideOptions
        ? overrideOptions.targetMarket
        : selectedCatalogMarketName;
    const effectiveTargetMarket =
      typeof rawTarget === 'string' &&
      rawTarget.trim() &&
      !/^(auto|all|all_markets|none|default)$/i.test(rawTarget.trim())
        ? rawTarget.trim()
        : null;

    setMessages((prev) => [...prev, userMsg]);
    if (!overrideText) setInput('');
    setSending(true);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmed,
          sessionId: chatSessionId,
          history: nextHistory,
          targetMarket: effectiveTargetMarket,
          options: {
            mode: overrideOptions?.mode ?? chatMode,
            searchPreset: overrideOptions?.searchPreset ?? searchPreset,
            topic: overrideOptions?.topic,
            timeRange: overrideOptions?.timeRange ?? (timeRange || undefined),
            homeTeam: overrideOptions?.homeTeam,
            awayTeam: overrideOptions?.awayTeam,
            competition: overrideOptions?.competition,
            targetMarket: effectiveTargetMarket,
            includeDomains: includeDomainsInput.trim() || undefined,
            excludeDomains: excludeDomainsInput.trim() || undefined,
            provider: provider === 'auto' ? undefined : provider,
            deepAnalysis:
              deepSearchMode === 'always'
                ? true
                : deepSearchMode === 'fast'
                  ? false
                  : undefined,
            maxResults: 6,
            bypassCache,
          },
        }),
      });

      const data = await parseApiResponse<{
        reply?: string;
        text?: string;
        intent?: string;
        sources?: ChatMessage['sources'];
        betSlip?: ChatMessage['betSlip'];
        matchContext?: ChatMessage['matchContext'];
        predictionCard?: ChatMessage['predictionCard'];
        predictionJson?: ChatMessage['predictionJson'];
        outcomeReport?: ChatMessage['outcomeReport'];
        settledPredictions?: ChatMessage['settledPredictions'];
        evidenceGate?: ChatMessage['evidenceGate'];
        historicalRecall?: ChatMessage['historicalRecall'];
        cacheKey?: string;
        toolTrace?: ChatMessage['toolTrace'];
        meta?: ChatMessage['meta'];
      }>(response, 'Chat request failed.');

      const modelMsg: ChatMessage = {
        id: `model-${Date.now()}`,
        role: 'model',
        text: data.reply || data.text || 'No response was generated.',
        sources: Array.isArray(data.sources) ? data.sources : [],
        betSlip: data.betSlip || null,
        matchContext: data.matchContext || null,
        predictionCard: data.predictionCard || null,
        predictionJson: data.predictionJson || null,
        outcomeReport: data.outcomeReport || null,
        settledPredictions: Array.isArray(data.settledPredictions) ? data.settledPredictions : undefined,
        evidenceGate: data.evidenceGate || null,
        historicalRecall: data.historicalRecall || null,
        cacheKey: data.cacheKey,
        toolTrace: Array.isArray(data.toolTrace) ? data.toolTrace : [],
        meta: data.meta,
        createdAt: Date.now(),
      };

      setMessages((prev) => [...prev, modelMsg]);
      setSelectedMessageId(modelMsg.id);
      await refreshStatus();
    } catch (err) {
      const offlineFailure = typeof navigator !== 'undefined' && !navigator.onLine;
      if (offlineFailure) {
        setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
        if (!overrideText) setInput(trimmed);
        setErrorBanner(
          'Offline mode: live 4-Check predictions require an active internet connection. Your staged prompt has been preserved.',
        );
      } else {
        setErrorBanner(err instanceof Error ? err.message : 'Unable to run match prediction.');
      }
    } finally {
      setSending(false);
    }
  }

  const attachScreenshotFile = useCallback(async (file: File) => {
    setErrorBanner(null);
    try {
      const attachment = await readScreenshotFile(file);
      setPendingScreenshot(attachment);
    } catch (err) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Unable to attach screenshot. Use PNG, JPEG, WEBP, or HEIC up to 10 MB.',
      );
    }
  }, []);

  const handleScreenshotDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDraggingScreenshot(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        void attachScreenshotFile(file);
      }
    },
    [attachScreenshotFile],
  );

  const handleTextareaPaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void attachScreenshotFile(file);
            return;
          }
        }
      }
    },
    [attachScreenshotFile],
  );

  useEffect(() => {
    function handleWindowPaste(e: ClipboardEvent) {
      if (activeTab !== 'chat' || toolsOpen) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void attachScreenshotFile(file);
            return;
          }
        }
      }
    }
    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [activeTab, attachScreenshotFile, toolsOpen]);

  const cancelScreenshotQueue = useCallback(() => {
    if (screenshotAbortRef.current) {
      screenshotAbortRef.current.abort();
      screenshotAbortRef.current = null;
    }
    const targetMsgId = activeScreenshotMsgIdRef.current;
    if (targetMsgId) {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== targetMsgId || !m.screenshotReport) return m;
          const report = m.screenshotReport;
          const existingResults = Array.isArray(report.results) ? report.results : [];
          const verifiedCount = existingResults.filter((r) =>
            Boolean(r.predictable && r.singleOutcome),
          ).length;
          const blockedCount = Math.max(0, existingResults.length - verifiedCount);
          const totalScanned = existingResults.length;
          const matchNoun = totalScanned === 1 ? 'match' : 'matches';
          const predNoun = verifiedCount === 1 ? 'verified prediction' : 'verified predictions';
          const checkedAtCat = `${new Intl.DateTimeFormat('en-ZM', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            timeZone: 'Africa/Lusaka',
          }).format(new Date())} CAT`;
          const cancelledItems: ScreenshotQueueItem[] = (report.queueItems || []).map((item) =>
            item.status === 'queued' || item.status === 'checking'
              ? { ...item, status: 'cancelled' }
              : item,
          );
          return {
            ...m,
            screenshotReport: {
              ...report,
              queueStatus: 'cancelled',
              cancelled: true,
              queueItems: cancelledItems,
              summary: {
                totalDetected: report.totalDetected ?? report.extraction?.fixtures?.length ?? totalScanned,
                totalScanned,
                verifiedCount,
                blockedCount,
                cancelled: true,
                checkedAtCat,
                summaryText: `${totalScanned} ${matchNoun} scanned · ${verifiedCount} ${predNoun} · ${blockedCount} blocked / NOT PREDICTABLE · Cancelled`,
              },
            },
          };
        }),
      );
      activeScreenshotMsgIdRef.current = null;
    }
    setSending(false);
    setScreenshotStreaming(false);
  }, []);

  async function analyzeScreenshot(attachment: PendingScreenshotAttachment, noteText = '') {
    if (sending) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorBanner(
        'Offline mode: screenshot Vision extraction and 4-Check verification require an active internet connection. Your attached screenshot remains staged.',
      );
      return;
    }
    if (isListening) {
      stopVoiceInput();
    }
    setErrorBanner(null);

    const trimmedNote = noteText.trim();
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: trimmedNote
        ? `${trimmedNote} (${attachment.fileName})`
        : `Analyze uploaded screenshot: ${attachment.fileName}`,
      screenshotPreviewUrl: attachment.previewUrl,
      screenshotFileName: attachment.fileName,
      createdAt: Date.now(),
    };

    const rawTarget = selectedCatalogMarketName;
    const effectiveTargetMarket =
      typeof rawTarget === 'string' &&
      rawTarget.trim() &&
      !/^(auto|all|all_markets|none|default)$/i.test(rawTarget.trim())
        ? rawTarget.trim()
        : null;

    const modelMsgId = `model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const initialReport: ScreenshotPredictResponse = {
      ok: true,
      readable: true,
      predictable: false,
      queueStatus: 'extracting',
      brand: 'Apex 90',
      lockedMarket: effectiveTargetMarket,
      marketMode: effectiveTargetMarket ? 'LOCKED_TARGET' : 'AUTO',
      unreadableReason: null,
      extraction: {
        confidence: 0,
        unreadableReason: null,
        mimeType: attachment.mimeType,
        byteSize: attachment.byteSize,
        fileName: attachment.fileName,
        fixtures: [],
      },
      results: [],
      queueItems: [],
    };

    const placeholderModelMsg: ChatMessage = {
      id: modelMsgId,
      role: 'model',
      text: 'Extracting fixtures from screenshot...',
      sources: [],
      predictionCard: null,
      predictionJson: null,
      screenshotPreviewUrl: attachment.previewUrl,
      screenshotFileName: attachment.fileName,
      screenshotReport: initialReport,
      createdAt: Date.now(),
    };

    const abortController = new AbortController();
    screenshotAbortRef.current = abortController;
    activeScreenshotMsgIdRef.current = modelMsgId;

    setMessages((prev) => [...prev, userMsg, placeholderModelMsg]);
    setSelectedMessageId(modelMsgId);
    setPendingScreenshot(null);
    if (trimmedNote) setInput('');
    setSending(true);
    setScreenshotStreaming(true);

    const updateModelReport = (updater: (msg: ChatMessage) => ChatMessage) => {
      setMessages((prev) => prev.map((m) => (m.id === modelMsgId ? updater(m) : m)));
    };

    const applySseEvent = (eventName: string, payload: Record<string, unknown>) => {
      if (eventName === 'vision_start') {
        updateModelReport((m) => ({
          ...m,
          screenshotReport: m.screenshotReport
            ? { ...m.screenshotReport, queueStatus: 'extracting' }
            : initialReport,
        }));
        return;
      }

      if (eventName === 'queue_init') {
        const extraction = payload.extraction as ScreenshotPredictResponse['extraction'] | undefined;
        const fixtures = Array.isArray(extraction?.fixtures) ? extraction.fixtures : [];
        const totalQueued = Number(payload.totalQueued) || fixtures.length;
        const queuedSlice = fixtures.slice(0, totalQueued);
        const queueItems: ScreenshotQueueItem[] = queuedSlice.map((fx, idx) => ({
          index: Number(fx.index) || idx + 1,
          queuePos: idx + 1,
          extractedFixture: fx as ExtractedScreenshotFixture,
          status: 'queued',
          result: null,
        }));

        updateModelReport((m) => ({
          ...m,
          text: `Detected ${totalQueued} fixture${totalQueued === 1 ? '' : 's'}. Starting 4-Check Verification Gate...`,
          screenshotReport: {
            ...(m.screenshotReport || initialReport),
            ok: true,
            readable: true,
            queueStatus: 'running',
            screenshotType: payload.screenshotType as ScreenshotType | undefined,
            totalDetected: Number(payload.totalDetected) || fixtures.length,
            activeQueuePos: 1,
            activeQueueTotal: totalQueued,
            activeMatchLabel: queuedSlice[0]
              ? `${queuedSlice[0].homeTeam} vs ${queuedSlice[0].awayTeam}`
              : undefined,
            lockedMarket: (payload.lockedMarket as string | null | undefined) ?? effectiveTargetMarket,
            marketMode: (payload.marketMode as string | undefined) || 'AUTO',
            extraction: extraction || initialReport.extraction,
            queueItems,
            results: [],
          },
        }));
        return;
      }

      if (eventName === 'fixture_checking') {
        const queuePos = Number(payload.queuePos) || 1;
        const total = Number(payload.total) || 1;
        const fx = (payload.extractedFixture || {}) as Partial<ExtractedScreenshotFixture>;
        const matchLabel =
          fx.homeTeam && fx.awayTeam ? `${fx.homeTeam} vs ${fx.awayTeam}` : `Match ${queuePos}`;

        updateModelReport((m) => {
          const prevReport = m.screenshotReport || initialReport;
          const nextQueue = (prevReport.queueItems || []).map((item) =>
            item.queuePos === queuePos ? { ...item, status: 'checking' as const } : item,
          );
          return {
            ...m,
            screenshotReport: {
              ...prevReport,
              queueStatus: 'running',
              activeQueuePos: queuePos,
              activeQueueTotal: total,
              activeMatchLabel: matchLabel,
              queueItems: nextQueue,
            },
          };
        });
        return;
      }

      if (eventName === 'fixture_result') {
        const queuePos = Number(payload.queuePos) || 1;
        const result = payload.result as ScreenshotFixtureGateResult | undefined;
        if (!result) return;

        updateModelReport((m) => {
          const prevReport = m.screenshotReport || initialReport;
          const existingResults = Array.isArray(prevReport.results) ? prevReport.results : [];
          const nextResults = [...existingResults, result];
          const itemStatus =
            result.predictable && result.singleOutcome ? 'predicted' : 'not_predictable';
          const nextQueue = (prevReport.queueItems || []).map((item) =>
            item.queuePos === queuePos
              ? { ...item, status: itemStatus as ScreenshotQueueItem['status'], result }
              : item,
          );
          const firstVerifiedCard =
            m.predictionCard ||
            (result.predictable ? result.predictionCard : null) ||
            existingResults[0]?.predictionCard ||
            result.predictionCard;
          const mergedSources =
            m.sources && m.sources.length > 0 ? m.sources : result.sources || [];

          return {
            ...m,
            sources: mergedSources,
            predictionCard: firstVerifiedCard || null,
            predictionJson: m.predictionJson || result.predictionJson || null,
            screenshotReport: {
              ...prevReport,
              predictable: prevReport.predictable || Boolean(result.predictable),
              results: nextResults,
              queueItems: nextQueue,
            },
          };
        });
        return;
      }

      if (eventName === 'unreadable') {
        const data = payload as unknown as ScreenshotPredictResponse;
        updateModelReport((m) => ({
          ...m,
          text: data.reply || data.unreadableReason || 'Screenshot was unreadable.',
          screenshotReport: {
            ...data,
            queueStatus: 'unreadable',
            queueItems: [],
          },
        }));
        return;
      }

      if (eventName === 'queue_complete') {
        const data = payload as unknown as ScreenshotPredictResponse;
        const wasCancelled = Boolean(data.cancelled);
        const finalResults = Array.isArray(data.results) ? data.results : [];
        updateModelReport((m) => {
          const prevQueue = m.screenshotReport?.queueItems || [];
          const nextQueue: ScreenshotQueueItem[] =
            prevQueue.length > 0
              ? prevQueue.map((item) => {
                  const matched = finalResults[item.queuePos - 1] || item.result;
                  if (matched) {
                    return {
                      ...item,
                      status:
                        matched.predictable && matched.singleOutcome
                          ? 'predicted'
                          : 'not_predictable',
                      result: matched,
                    };
                  }
                  return wasCancelled ? { ...item, status: 'cancelled' } : item;
                })
              : finalResults.map((res, idx) => ({
                  index: Number(res.extractedFixture?.index) || idx + 1,
                  queuePos: idx + 1,
                  extractedFixture: res.extractedFixture,
                  status:
                    res.predictable && res.singleOutcome ? 'predicted' : 'not_predictable',
                  result: res,
                }));

          return {
            ...m,
            text:
              data.reply ||
              data.text ||
              (data.summary as ScreenshotQueueSummary | undefined)?.summaryText ||
              'Screenshot queue complete.',
            sources: Array.isArray(data.sources) ? data.sources : m.sources || [],
            predictionCard: data.predictionCard || m.predictionCard || null,
            predictionJson: data.predictionJson || m.predictionJson || null,
            screenshotReport: {
              ...data,
              queueStatus: wasCancelled ? 'cancelled' : 'complete',
              queueItems: nextQueue,
            },
          };
        });
        return;
      }

      if (eventName === 'error_event') {
        const errText =
          typeof payload.error === 'string' && payload.error.trim()
            ? payload.error
            : 'Screenshot analysis failed.';
        setErrorBanner(errText);
        updateModelReport((m) => ({
          ...m,
          text: errText,
          screenshotReport: {
            ...(m.screenshotReport || initialReport),
            ok: false,
            readable: false,
            queueStatus: 'error',
            error: errText,
            unreadableReason:
              (typeof payload.unreadableReason === 'string' ? payload.unreadableReason : null) ||
              errText,
          },
        }));
      }
    };

    try {
      const response = await fetch('/api/predict-screenshot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          imageBase64: attachment.base64Data,
          mimeType: attachment.mimeType,
          fileName: attachment.fileName,
          targetMarket: effectiveTargetMarket,
          bypassCache,
          stream: true,
        }),
        signal: abortController.signal,
      });

      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || !contentType.includes('text/event-stream') || !response.body) {
        const data = await parseApiResponse<ScreenshotPredictResponse>(
          response,
          'Screenshot analysis request failed.',
        );
        const fallbackResults = Array.isArray(data.results) ? data.results : [];
        const fallbackQueue: ScreenshotQueueItem[] = fallbackResults.map((res, idx) => ({
          index: Number(res.extractedFixture?.index) || idx + 1,
          queuePos: idx + 1,
          extractedFixture: res.extractedFixture,
          status: res.predictable && res.singleOutcome ? 'predicted' : 'not_predictable',
          result: res,
        }));
        updateModelReport((m) => ({
          ...m,
          text: data.reply || data.text || data.unreadableReason || 'Screenshot analyzed.',
          sources: Array.isArray(data.sources) ? data.sources : [],
          predictionCard: data.predictionCard || null,
          predictionJson: data.predictionJson || null,
          screenshotReport: {
            ...data,
            queueStatus: data.readable ? 'complete' : 'unreadable',
            queueItems: fallbackQueue,
          },
        }));
        await refreshStatus();
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          const sepLen = buffer.slice(boundary).startsWith('\r\n\r\n') ? 4 : 2;
          buffer = buffer.slice(boundary + sepLen);

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split(/\r?\n/)) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            try {
              const parsedPayload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
              applySseEvent(eventName, parsedPayload);
            } catch {
              // Ignore malformed SSE JSON chunk
            }
          }

          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }

      await refreshStatus();
    } catch (err) {
      const isAbort =
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      if (!isAbort) {
        const offlineFailure = typeof navigator !== 'undefined' && !navigator.onLine;
        const errMsg = offlineFailure
          ? 'Offline mode: screenshot Vision extraction and 4-Check verification require an active internet connection. Your staged screenshot has been restored.'
          : err instanceof Error
            ? err.message
            : 'Unable to analyze uploaded screenshot.';
        if (offlineFailure) {
          setPendingScreenshot(attachment);
          if (trimmedNote) setInput(trimmedNote);
          setMessages((prev) =>
            prev.filter((m) => m.id !== userMsg.id && m.id !== modelMsgId),
          );
        } else {
          updateModelReport((m) => ({
            ...m,
            text: errMsg,
            screenshotReport: {
              ...(m.screenshotReport || initialReport),
              ok: false,
              readable: false,
              queueStatus: 'error',
              error: errMsg,
              unreadableReason: errMsg,
            },
          }));
        }
        setErrorBanner(errMsg);
      }
    } finally {
      if (screenshotAbortRef.current === abortController) {
        screenshotAbortRef.current = null;
      }
      if (activeScreenshotMsgIdRef.current === modelMsgId) {
        activeScreenshotMsgIdRef.current = null;
      }
      setSending(false);
      setScreenshotStreaming(false);
    }
  }

  function handlePrimarySubmit() {
    if (sending) return;
    if (pendingScreenshot) {
      void analyzeScreenshot(pendingScreenshot, input);
      return;
    }
    if (input.trim()) {
      void sendMessage();
    }
  }

  const runHealthProbe = useCallback(async () => {
    setHealthLoading(true);
    setHealthError(null);
    try {
      const res = await fetch('/api/health/checks?probe=true');
      const data = await parseApiResponse<HealthChecksResponse>(
        res,
        'Failed to run 4-check health diagnostics.',
      );
      setHealthData(data);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Diagnostic check failed.');
    } finally {
      setHealthLoading(false);
    }
  }, []);

  function handlePredictMatch(home: string, away: string, league?: string, targetMarket?: string) {
    const cleanHome = home.trim();
    const cleanAway = away.trim();
    if (!cleanHome || !cleanAway || sending) return;

    const cleanLeague = league && league !== 'Auto-Detect' ? league.trim() : '';
    const cleanMarket =
      targetMarket && !/^(auto|all|all_markets|none|default)$/i.test(targetMarket.trim())
        ? targetMarket.trim()
        : '';
    if (!cleanMarket) {
      setSelectedCatalogMarketName(null);
    }
    setHomeInput(cleanHome);
    setAwayInput(cleanAway);
    setLeagueInput(cleanLeague || 'Auto-Detect');
    setChatMode('football');
    setActiveTab('chat');
    setToolsOpen(false);

    const prompt = cleanMarket
      ? `Evaluate ${cleanHome} vs ${cleanAway}${cleanLeague ? ` (${cleanLeague})` : ''} for "${cleanMarket}"`
      : `Predict ${cleanHome} vs ${cleanAway}${
          cleanLeague ? ` (${cleanLeague})` : ''
        }: give a clear verdict and pick with calibrated confidence and concise key reasons.`;

    void sendMessage(prompt, {
      mode: 'football',
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      competition: cleanLeague || undefined,
      targetMarket: cleanMarket || null,
    });
  }

  function handleNewPrediction() {
    cancelScreenshotQueue();
    setMessages([]);
    setSelectedMessageId(null);
    setSelectedCatalogMarketName(null);
    setPendingScreenshot(null);
    setStandingsByMsgId({});
    setStandingsError(null);
    setExpandedSources({});
    setErrorBanner(null);
    setChatMode('auto');
    setChatSessionId(`apex90-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    setActiveTab('chat');
  }

  function handleBriefNewsInChat(prompt: string, newsTimeRange: string) {
    setChatMode('general');
    setActiveTab('chat');
    setToolsOpen(false);
    void sendMessage(prompt, {
      mode: 'general',
      topic: 'news',
      timeRange: newsTimeRange || 'day',
    });
  }

  async function handleSavePrediction(msgId: string, card: PredictionCardData) {
    if (!user) {
      await signInWithGoogle();
      return;
    }
    setSavingMsgId(msgId);
    setSavedError(null);
    try {
      const token = await getIdToken();
      if (!token) {
        throw new Error('Authentication session expired. Please sign in again.');
      }
      const res = await fetch('/api/predictions/saved', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ card }),
      });
      await parseApiResponse<Record<string, unknown>>(res, 'Unable to save prediction.');
      if (user.uid && user.emailVerified) {
        await syncSavedPredictionToFirestore(user.uid, card);
      }
      setSavedMsgIds((prev) => ({ ...prev, [msgId]: true }));
      await fetchSavedPredictions();
    } catch (err) {
      setSavedError(err instanceof Error ? err.message : 'Unable to save prediction.');
    } finally {
      setSavingMsgId(null);
    }
  }

  async function handleDeleteSavedPrediction(predictionId: number) {
    if (!user) return;
    setSavedError(null);
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/predictions/saved/${predictionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      await parseApiResponse<Record<string, unknown>>(res, 'Failed to delete saved prediction.');
      setSavedPredictions((prev) => prev.filter((item) => item.id !== predictionId));
    } catch (err) {
      setSavedError(err instanceof Error ? err.message : 'Unable to delete saved prediction.');
    }
  }

  function handleOpenSavedPrediction(item: SavedPredictionRecord) {
    try {
      const parsedCard = JSON.parse(item.cardPayloadJson) as PredictionCardData;
      const syntheticMsg: ChatMessage = {
        id: `saved-${item.id}-${Date.now()}`,
        role: 'model',
        text: parsedCard.analysis || `${item.matchTitle} (${item.competition}) — ${item.bestPick}`,
        predictionCard: parsedCard,
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, syntheticMsg]);
      setSelectedMessageId(syntheticMsg.id);
      setActiveTab('chat');
      setToolsOpen(false);
    } catch {
      setSavedError('Unable to parse saved prediction card.');
    }
  }

  const baseUpcoming = slateFixtures;
  const mergedUpcoming = (() => {
    if (liveFixtures.length === 0) return baseUpcoming;
    const seenKeys = new Set(
      liveFixtures.map(
        (f) => `${f.homeTeam.toLowerCase()}::${f.awayTeam.toLowerCase()}`,
      ),
    );
    const remaining = baseUpcoming.filter(
      (f) => !seenKeys.has(`${f.homeTeam.toLowerCase()}::${f.awayTeam.toLowerCase()}`),
    );
    return [...liveFixtures, ...remaining];
  })();

  const slateLeagues = Array.from(
    new Set(
      mergedUpcoming
        .map((f) => String(f.competition || '').trim())
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b));

  const activeLeagueInFilter = slateFilter.startsWith('league:') ? slateFilter.slice(7) : '';
  const leagueFilterOptions =
    activeLeagueInFilter && !slateLeagues.includes(activeLeagueInFilter)
      ? [activeLeagueInFilter, ...slateLeagues]
      : slateLeagues;

  const shownUpcoming = (() => {
    let list = [...mergedUpcoming];

    if (slateFilter.startsWith('status:')) {
      const targetBucket = slateFilter.slice(7) as FixtureStatusBucket;
      list = list.filter((f) => classifyFixtureStatus(f.status) === targetBucket);
    } else if (slateFilter.startsWith('league:')) {
      const targetLeague = slateFilter.slice(7);
      list = list.filter((f) => String(f.competition || '').trim() === targetLeague);
    }

    const compareKickoff = (a: FixtureItem, b: FixtureItem) => {
      const ta = a.utcDate ? Date.parse(a.utcDate) : Number.MAX_SAFE_INTEGER;
      const tb = b.utcDate ? Date.parse(b.utcDate) : Number.MAX_SAFE_INTEGER;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return 0;
    };

    if (slateFilter === 'sort:league') {
      list.sort((a, b) => {
        const compDiff = String(a.competition || '').localeCompare(String(b.competition || ''));
        if (compDiff !== 0) return compDiff;
        const stDiff =
          STATUS_SORT_PRIORITY[classifyFixtureStatus(a.status)] -
          STATUS_SORT_PRIORITY[classifyFixtureStatus(b.status)];
        if (stDiff !== 0) return stDiff;
        return compareKickoff(a, b);
      });
    } else if (slateFilter === 'sort:status') {
      list.sort((a, b) => {
        const stDiff =
          STATUS_SORT_PRIORITY[classifyFixtureStatus(a.status)] -
          STATUS_SORT_PRIORITY[classifyFixtureStatus(b.status)];
        if (stDiff !== 0) return stDiff;
        return compareKickoff(a, b);
      });
    } else if (slateFilter.startsWith('league:') || slateFilter.startsWith('status:')) {
      list.sort((a, b) => {
        const stDiff =
          STATUS_SORT_PRIORITY[classifyFixtureStatus(a.status)] -
          STATUS_SORT_PRIORITY[classifyFixtureStatus(b.status)];
        if (stDiff !== 0) return stDiff;
        return compareKickoff(a, b);
      });
    }

    const cap = slateFilter === 'sort:kickoff' ? 12 : 16;
    return list.slice(0, cap);
  })();

  return (
    <div
      className={`relative min-h-screen flex flex-col bg-transparent ${
        theme === 'dark' ? 'dark text-slate-100' : 'text-slate-900'
      }`}
    >
      <ApexBackgroundStage />
      <PWAOfflineBanner />

      {/* Clean Minimal Top Bar */}
      <header className="apex-glass-bar sticky top-0 z-20 pt-safe px-safe border-b border-slate-200 dark:border-slate-800/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 sm:gap-8 px-4 py-2.5 sm:px-6 sm:py-3">
          <div className="flex items-center gap-3 min-w-0">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                setActiveTab('chat');
              }}
              className="inline-flex items-center gap-2 font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap shrink-0"
            >
              <img
                src="/assets/aistudio/IMG_1650_9e6138ca.jpeg"
                alt="Apex 90"
                className="h-8 w-8 rounded-lg object-cover border border-slate-200 dark:border-slate-700"
              />
              <span>Apex 90</span>
            </a>
            {activeTab !== 'chat' && (
              <button
                type="button"
                onClick={() => setActiveTab('chat')}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Back
              </button>
            )}
          </div>

          <nav aria-label="Primary workspace navigation" className="hidden sm:flex items-center gap-5">
            {PRIMARY_NAV_TABS.map((nav) => (
              <button
                key={nav.id}
                type="button"
                onClick={() => setActiveTab(nav.id)}
                className={`relative min-h-[36px] px-1 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 border-b-2 ${
                  activeTab === nav.id
                    ? 'border-emerald-600 text-emerald-800 dark:border-emerald-400 dark:text-emerald-300'
                    : 'border-transparent text-slate-600 hover:text-slate-950 hover:border-slate-300 dark:text-slate-300 dark:hover:text-white dark:hover:border-slate-600'
                }`}
              >
                <span>{nav.label}</span>
                {nav.id === 'slips' && stagedZmwLegs.length > 0 && (
                  <span className="font-mono text-[10px] font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    ({stagedZmwLegs.length})
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallHeaderButton />

            <button
              type="button"
              onClick={() => setToolsOpen(true)}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <LayoutGrid className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              Tools
            </button>

            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4 text-amber-400" aria-hidden="true" />
              ) : (
                <Moon className="h-4 w-4 text-slate-600" aria-hidden="true" />
              )}
            </button>

            {messages.length > 0 && activeTab === 'chat' && (
              <button
                type="button"
                onClick={handleNewPrediction}
                className="min-h-[38px] rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap shrink-0"
              >
                New
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main
        className={`apex-app-shell flex-1 flex flex-col min-h-0 px-safe ${
          activeTab !== 'chat' || messages.length === 0 ? 'pb-16 sm:pb-0' : ''
        }`}
      >
        {activeTab === 'slips' && (
          <Apex90Workspace
            slipCount={stagedZmwLegs.length}
            matchesContent={
              <BetSlipView
                onInspectMatch={handlePredictMatch}
                onOpenLive={() => setActiveTab('live')}
                initialTargetMarket={selectedCatalogMarketName}
                stagedZmwLegs={stagedZmwLegs}
                onUpdateStagedZmwLegs={setStagedZmwLegs}
                onClearStagedZmwLegs={() => setStagedZmwLegs([])}
                onSwapPoolChange={setSlipSwapPool}
              />
            }
            betSlipContent={
              <UniversalSlipDrawer
                inline
                stagedLegs={stagedZmwLegs}
                onUpdateStagedLegs={setStagedZmwLegs}
                onClearStagedLegs={() => setStagedZmwLegs([])}
                swapPool={slipSwapPool}
              />
            }
          />
        )}

        {activeTab === 'archive' && (
          <ArchiveHubView
            onOpenPredict={() => setActiveTab('chat')}
            onOpenSlips={() => setActiveTab('slips')}
          />
        )}

        {activeTab === 'workspace' && (
          <WorkspaceHubView savedPredictions={savedPredictions} />
        )}

        {activeTab === 'markets' && (
          <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
            <div className="mx-auto w-full max-w-5xl rounded-xl border border-slate-200 bg-white/90 p-4 sm:p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900/80">
              <MarketCatalogBrowser
                showMatchQuickTester
                selectedMarketName={selectedCatalogMarketName}
                onSelectMarket={(mkt: CatalogMarketItem) => {
                  setSelectedCatalogMarketName(mkt.name);
                }}
                onAnalyzeInChat={(mkt: CatalogMarketItem, home?: string, away?: string) => {
                  // Run one-off evaluation for this market without leaving global chat selector locked
                  setSelectedCatalogMarketName(null);
                  handlePredictMatch(home || 'Arsenal', away || 'Chelsea', undefined, mkt.name);
                }}
                onClearSelection={() => setSelectedCatalogMarketName(null)}
              />
              {selectedCatalogMarketName && (
                <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 pt-4 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => setActiveTab('slips')}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  >
                    <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    Build Bet Slip with &ldquo;{selectedCatalogMarketName}&rdquo;
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'live' && <LiveTrackerView onInspectMatch={handlePredictMatch} />}

        {activeTab === 'terminal' && <SplitTerminalDashboard />}

        {activeTab === 'smart-match' && <SmartMatchView onInspectMatch={handlePredictMatch} />}

        {activeTab === 'ledger' && <LedgerDashboardView />}

        {activeTab === 'news' && (
          <LiveNewsView onBriefWithAI={handleBriefNewsInChat} onRefreshStatus={refreshStatus} />
        )}

        {activeTab === 'brain' && <CortexisBrainView />}

        {activeTab === 'tester' && (
          <SearchTesterView
            status={status}
            onRefreshStatus={refreshStatus}
            onPredictMatch={handlePredictMatch}
          />
        )}

        {activeTab === 'contract' && <ContractDocsView status={status} />}

        {activeTab === 'chat' && (
          <div className="flex flex-1 flex-col min-h-0">
            {/* Hidden file input shared by both landing dropzone & docked screenshot button */}
            <input
              ref={screenshotInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/heic,.png,.jpg,.jpeg,.webp,.heic"
              aria-label="Upload or paste match screenshot"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void attachScreenshotFile(file);
                }
                e.currentTarget.value = '';
              }}
            />

            {/* Main Thread / Focused Landing Canvas (Single Primary Document Scroll) */}
            <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
              <div className="mx-auto w-full max-w-3xl space-y-5">
                {messages.length === 0 ? (
                  <div className="mx-auto max-w-2xl space-y-5 pt-4 sm:pt-10">
                    <div className="space-y-1.5">
                      <h1 className="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-4xl">
                        Match Prediction &amp; Screenshot Gate
                      </h1>
                      <p className="text-sm text-slate-600 dark:text-slate-400">
                        Upload or paste a match screenshot, or type a fixture. Every call clears the 4-Check Verification Gate across all 220 markets in Africa/Lusaka (CAT).
                      </p>
                    </div>

                    {/* Clean Minimal Single Prediction Bar Card */}
                    <section
                      aria-label="Match Prediction Bar"
                      onDragOver={(e) => {
                        e.preventDefault();
                        setIsDraggingScreenshot(true);
                      }}
                      onDragLeave={(e) => {
                        e.preventDefault();
                        setIsDraggingScreenshot(false);
                      }}
                      onDrop={handleScreenshotDrop}
                      className={`apex-glass-card rounded-xl border p-4 sm:p-5 space-y-3.5 transition-colors ${
                        isDraggingScreenshot
                          ? 'border-emerald-500 ring-2 ring-emerald-500/25'
                          : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      {/* Screenshot Dropzone / Upload Trigger */}
                      {pendingScreenshot ? (
                        <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5 dark:border-emerald-800/70 dark:bg-emerald-950/35">
                          <div className="flex items-center gap-3 min-w-0">
                            <img
                              src={pendingScreenshot.previewUrl}
                              alt={pendingScreenshot.fileName}
                              referrerPolicy="no-referrer"
                              className="h-14 w-20 shrink-0 rounded-md border border-slate-200 object-cover bg-slate-900 dark:border-slate-700"
                            />
                            <div className="min-w-0">
                              <div className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                {pendingScreenshot.fileName}
                              </div>
                              <div className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400 tabular-nums">
                                Ready for Vision Extraction ·{' '}
                                {Math.max(1, Math.round(pendingScreenshot.byteSize / 1024))} KB
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPendingScreenshot(null)}
                            aria-label="Remove attached screenshot"
                            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:text-rose-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => screenshotInputRef.current?.click()}
                          className="flex w-full items-center justify-between gap-3 rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3.5 py-3 text-left transition-colors hover:border-emerald-600 hover:bg-emerald-50/40 dark:border-slate-700 dark:bg-slate-900/50 dark:hover:border-emerald-500"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-emerald-700 dark:border-slate-700 dark:bg-slate-800 dark:text-emerald-400">
                              <Upload className="h-4 w-4" aria-hidden="true" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-slate-900 dark:text-white">
                                Upload or Paste Match Screenshot
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                PNG, JPEG, WEBP, or HEIC up to 10 MB · Drag &amp; drop or press Ctrl+V
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                            Choose Image
                          </span>
                        </button>
                      )}

                      {/* Match / Fixture Text Input + Analyze & Verify Button */}
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handlePrimarySubmit();
                        }}
                        className="flex flex-col gap-2.5 sm:flex-row sm:items-stretch"
                      >
                        <textarea
                          ref={queryInputRef}
                          rows={1}
                          value={input}
                          onChange={(e) => setInput(e.target.value)}
                          onPaste={handleTextareaPaste}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              handlePrimarySubmit();
                            }
                          }}
                          placeholder={
                            pendingScreenshot
                              ? 'Optional note (or click Analyze & Verify)...'
                              : 'Enter fixture (e.g. Arsenal vs Chelsea) — AUTO catalog mode'
                          }
                          className="max-h-32 min-h-[46px] flex-1 resize-none rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500"
                        />

                        <button
                          type="submit"
                          disabled={sending || (!input.trim() && !pendingScreenshot)}
                          className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-lg bg-emerald-600 px-5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap shrink-0"
                        >
                          <span>{sending ? 'Verifying...' : 'Analyze & Verify'}</span>
                          <ArrowRight className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </form>

                      {/* Active Market Lock Notice ONLY when non-AUTO override is chosen */}
                      {selectedCatalogMarketName && (
                        <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-amber-800 dark:text-amber-300">
                          <span>Locked Target Market: {selectedCatalogMarketName}</span>
                          <button
                            type="button"
                            onClick={() => setSelectedCatalogMarketName(null)}
                            className="font-semibold underline hover:no-underline"
                          >
                            Reset to AUTO
                          </button>
                        </div>
                      )}
                    </section>

                    <PWAInstallBanner variant="inline" />
                  </div>
                ) : (
                  messages.map((msg) => {
                    if (msg.role === 'user') {
                      return (
                        <div key={msg.id} className="flex justify-end">
                          <div className="max-w-xl space-y-2 rounded-2xl bg-slate-900 px-4 py-2.5 text-sm leading-relaxed text-white dark:bg-emerald-700">
                            {msg.screenshotPreviewUrl && (
                              <img
                                src={msg.screenshotPreviewUrl}
                                alt={msg.screenshotFileName || 'Uploaded screenshot'}
                                referrerPolicy="no-referrer"
                                className="max-h-40 w-auto rounded-lg border border-white/20 object-cover"
                              />
                            )}
                            <div>{msg.text}</div>
                          </div>
                        </div>
                      );
                    }

                    const sourcesCount = msg.sources?.length ?? 0;
                    const sourcesOpen = Boolean(expandedSources[msg.id]);

                    return (
                      <article
                        key={msg.id}
                        onClick={() => setSelectedMessageId(msg.id)}
                        className="space-y-2.5"
                      >
                        {msg.screenshotReport ? (
                          <div className="space-y-2">
                            <ScreenshotResultCard
                              report={msg.screenshotReport}
                              previewUrl={msg.screenshotPreviewUrl}
                              fileName={msg.screenshotFileName}
                              allSources={msg.sources}
                              highlightedCitation={hoveredCitation}
                              onCitationHover={setHoveredCitation}
                              onSavePrediction={(card) => void handleSavePrediction(msg.id, card)}
                              saving={savingMsgId === msg.id}
                              saved={Boolean(savedMsgIds[msg.id])}
                              userSignedIn={Boolean(user)}
                              onEvaluateTargetMarket={(home, away, comp, mkt) => {
                                if (!mkt) setSelectedCatalogMarketName(null);
                                handlePredictMatch(home, away, comp, mkt);
                              }}
                              onOpenMarketCatalog={() => setActiveTab('markets')}
                              onCancelQueue={cancelScreenshotQueue}
                              onAddToZmwSlip={handleAddToZmwSlip}
                            />
                            {(sourcesCount > 0 || msg.predictionJson) && (
                              <div className="flex justify-end px-1">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedMessageId(msg.id);
                                    setDrawerSection('companion');
                                    setRailView('trace');
                                    setToolsOpen(true);
                                  }}
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                                >
                                  Inspect in Tools
                                </button>
                              </div>
                            )}
                          </div>
                        ) : msg.predictionCard ? (
                          <div className="space-y-2">
                            <PredictionCard
                              card={msg.predictionCard}
                              allSources={msg.sources}
                              highlightedCitation={hoveredCitation}
                              onCitationHover={setHoveredCitation}
                              onEvaluateTargetMarket={(home, away, comp, mkt) => {
                                if (!mkt) setSelectedCatalogMarketName(null);
                                handlePredictMatch(home, away, comp, mkt);
                              }}
                              onOpenMarketCatalog={() => setActiveTab('markets')}
                            />

                            <div className="flex flex-wrap items-center justify-end gap-2 px-1">
                              {(() => {
                                const staged = predictionCardToStagedLeg(msg.predictionCard!);
                                if (!staged) return null;
                                return (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleAddToZmwSlip([staged]);
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950/70"
                                  >
                                    <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                                    Add to ZMW Slip
                                  </button>
                                );
                              })()}

                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedMessageId(msg.id);
                                  setDrawerSection('companion');
                                  setRailView('trace');
                                  setToolsOpen(true);
                                }}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                              >
                                Inspect in Tools
                              </button>

                              <button
                                type="button"
                                disabled={savingMsgId === msg.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleSavePrediction(msg.id, msg.predictionCard!);
                                }}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                                  savedMsgIds[msg.id]
                                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                                }`}
                              >
                                <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
                                {savingMsgId === msg.id
                                  ? 'Saving...'
                                  : savedMsgIds[msg.id]
                                    ? 'Saved'
                                    : user
                                      ? 'Save Pick'
                                      : 'Sign in to Save'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="app-container apex-glass-card rounded-xl border border-slate-200 p-4 space-y-3 dark:border-slate-800 sm:p-5">
                            {msg.outcomeReport && (
                              <div className="rounded-lg border border-slate-200 bg-slate-50/90 p-3 space-y-2 dark:border-slate-800 dark:bg-slate-900/60">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2 text-xs">
                                    <span
                                      className={`inline-flex items-center rounded-md px-2 py-0.5 font-mono text-[11px] font-bold tracking-tight ${
                                        msg.outcomeReport.isFinished
                                          ? 'bg-slate-900 text-white dark:bg-emerald-500/20 dark:text-emerald-300'
                                          : msg.outcomeReport.isPostponedOrVoid
                                            ? 'border border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                            : 'border border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300'
                                      }`}
                                    >
                                      {msg.outcomeReport.statusLabel}
                                    </span>
                                    {msg.outcomeReport.competition && (
                                      <span className="font-medium text-slate-700 dark:text-slate-300">
                                        {msg.outcomeReport.competition}
                                      </span>
                                    )}
                                    {(msg.outcomeReport.kickoffCat || msg.outcomeReport.date) && (
                                      <span className="text-slate-500 tabular-nums dark:text-slate-400">
                                        · {msg.outcomeReport.kickoffCat || `${msg.outcomeReport.date} CAT`}
                                      </span>
                                    )}
                                  </div>
                                  {msg.outcomeReport.finalScore && (
                                    <span className="rounded-md bg-white px-2.5 py-0.5 font-mono text-sm font-bold text-slate-950 tabular-nums border border-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-white">
                                      {msg.outcomeReport.isFinished ? 'FT: ' : ''}
                                      {msg.outcomeReport.finalScore}
                                      {msg.outcomeReport.htScore ? ` (HT ${msg.outcomeReport.htScore})` : ''}
                                    </span>
                                  )}
                                </div>

                                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                                  {msg.outcomeReport.winnerCallout}
                                  {msg.outcomeReport.extraTimeScore ? ` · AET ${msg.outcomeReport.extraTimeScore}` : ''}
                                  {msg.outcomeReport.penaltyScore ? ` · Pens ${msg.outcomeReport.penaltyScore}` : ''}
                                  {msg.outcomeReport.statusReason
                                    ? ` · ${msg.outcomeReport.statusReason}`
                                    : msg.outcomeReport.lastKnownStatus
                                      ? ` · Last-known: ${msg.outcomeReport.lastKnownStatus}`
                                      : ''}
                                </div>

                                {((msg.settledPredictions && msg.settledPredictions.length > 0) ||
                                  (msg.outcomeReport.settledPredictions &&
                                    msg.outcomeReport.settledPredictions.length > 0)) && (
                                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                    {(msg.settledPredictions || msg.outcomeReport.settledPredictions || []).map(
                                      (sp, spIdx) => {
                                        const st = String(sp.status || '').toUpperCase();
                                        const pillClass =
                                          st === 'WON'
                                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                                            : st === 'LOST'
                                              ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                                              : st === 'VOID'
                                                ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                                : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                                        const badgeLabel =
                                          sp.badge ||
                                          (st === 'WON'
                                            ? '✅ WON'
                                            : st === 'LOST'
                                              ? '❌ LOST'
                                              : st === 'VOID'
                                                ? '⚪ VOID'
                                                : '⏳ PENDING');
                                        return (
                                          <span
                                            key={sp.predictionId || `chat-sp-${spIdx}`}
                                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${pillClass}`}
                                          >
                                            <span>{badgeLabel}</span>
                                            <span>·</span>
                                            <span>
                                              {sp.selection}
                                              {sp.market ? ` (${sp.market})` : ''}
                                            </span>
                                          </span>
                                        );
                                      },
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                            <MarkdownWithCitations
                              text={msg.text}
                              sources={msg.sources}
                              onCitationHover={setHoveredCitation}
                            />

                            {sourcesCount > 0 && msg.sources && (
                              <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setExpandedSources((prev) => ({
                                      ...prev,
                                      [msg.id]: !prev[msg.id],
                                    }));
                                  }}
                                  className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                                >
                                  {sourcesOpen ? (
                                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                  )}
                                  Sources ({sourcesCount})
                                </button>
                                {sourcesOpen && (
                                  <SourceCards
                                    sources={msg.sources}
                                    highlightedIndex={hoveredCitation}
                                  />
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}

                {sending && !screenshotStreaming && (
                  <div className="app-container apex-glass-card rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                    <div className="flex items-center gap-2.5 text-sm font-medium text-slate-700 dark:text-slate-300">
                      <Search className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      Running Vision OCR &amp; 4-Check Verification Gate (Historical, Web News, Football API, AI Reasoning)...
                    </div>
                  </div>
                )}

                {(errorBanner || authError) && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
                    {errorBanner || authError}
                  </div>
                )}

                {/* Collapsible Advanced Controls & Diagnostics (Collapsed by Default) */}
                <div className={messages.length === 0 ? 'mx-auto max-w-2xl' : ''}>
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="inline-flex items-center gap-2 text-xs font-semibold text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    <span>Advanced Controls &amp; Diagnostics</span>
                    {advancedOpen ? (
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>

                  {advancedOpen && (
                    <section
                      aria-label="Advanced Controls and Diagnostics"
                      className="mt-3 apex-glass-card rounded-xl border border-slate-200 p-4 divide-y divide-slate-200 dark:border-slate-800 dark:divide-slate-800/80 space-y-4"
                    >
                      {/* Target Market Override + Voice + Cache */}
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <label
                              htmlFor="chat-target-market-select"
                              className="font-semibold text-slate-700 dark:text-slate-200"
                            >
                              Target Market:
                            </label>
                            <select
                              id="chat-target-market-select"
                              aria-label="Target Market"
                              value={selectedCatalogMarketName || 'AUTO'}
                              onChange={(e) => {
                                const val = e.target.value;
                                setSelectedCatalogMarketName(val === 'AUTO' ? null : val);
                              }}
                              className="h-8 max-w-[260px] rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-800 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                            >
                              <option value="AUTO">Auto — Best Stat-Backed Market</option>
                              {catalogGroups.map((cat) => (
                                <optgroup key={cat.id} label={`${cat.shortName} (${cat.markets.length})`}>
                                  {cat.markets.map((mkt) => (
                                    <option key={mkt.id} value={mkt.name}>
                                      {mkt.name}
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => setActiveTab('markets')}
                              className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                            >
                              Browse 220
                            </button>
                            {selectedCatalogMarketName && (
                              <button
                                type="button"
                                onClick={() => setSelectedCatalogMarketName(null)}
                                className="font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                              >
                                Reset to Auto
                              </button>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {voiceSupported && (
                              <button
                                type="button"
                                onClick={toggleVoiceInput}
                                disabled={sending}
                                className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium ${
                                  isListening
                                    ? 'border-rose-600 bg-rose-600 text-white'
                                    : 'border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                                }`}
                              >
                                {isListening ? (
                                  <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                                ) : (
                                  <Mic className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                                )}
                                {isListening ? 'Stop Voice' : 'Voice Input'}
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => setToolsOpen(true)}
                              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            >
                              Filters &amp; Standings
                            </button>
                          </div>
                        </div>

                        <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300 select-none">
                          <input
                            type="checkbox"
                            checked={bypassCache}
                            onChange={(e) => setBypassCache(e.target.checked)}
                            className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-600"
                          />
                          Force fresh 4-Check lookup (bypass cache)
                        </label>
                      </div>

                      {/* 4-Check Health Diagnostics */}
                      <div className="pt-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-slate-800 dark:text-slate-100">
                            4-Check Gate Health Diagnostics
                          </span>
                          <button
                            type="button"
                            onClick={() => void runHealthProbe()}
                            disabled={healthLoading}
                            className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 hover:underline disabled:opacity-50 dark:text-emerald-400"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${healthLoading ? 'animate-spin' : ''}`}
                              aria-hidden="true"
                            />
                            {healthLoading ? 'Probing...' : 'Run Live Health Check'}
                          </button>
                        </div>

                        {healthError && (
                          <div className="text-xs text-rose-700 dark:text-rose-400">{healthError}</div>
                        )}

                        {healthData?.checks && (
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
                            {Object.entries(healthData.checks).map(([key, item]) => (
                              <div
                                key={key}
                                className="flex items-start justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 dark:border-slate-800 dark:bg-slate-900/60"
                              >
                                <div className="min-w-0">
                                  <div className="font-semibold text-slate-900 dark:text-white truncate">
                                    {key}
                                  </div>
                                  {item.detail && (
                                    <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                                      {item.detail}
                                    </div>
                                  )}
                                </div>
                                <span
                                  className={`inline-flex items-center gap-1 font-mono text-[10px] font-bold shrink-0 ${
                                    item.ok
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-rose-700 dark:text-rose-400'
                                  }`}
                                >
                                  {item.ok ? (
                                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                                  ) : (
                                    <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  {item.ok ? 'OK' : 'DEGRADED'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Upcoming Games Slate Moved Inside Advanced Controls */}
                      <div className="pt-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-slate-800 dark:text-slate-100">
                            Upcoming &amp; Live Match Slate
                          </span>
                          <div className="flex items-center gap-2">
                            <select
                              aria-label="Filter or sort upcoming fixtures"
                              value={slateFilter}
                              onChange={(e) => setSlateFilter(e.target.value)}
                              className="h-7 max-w-[190px] rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            >
                              <optgroup label="Sort Fixtures">
                                <option value="sort:kickoff">Sort: Soonest Kickoff</option>
                                <option value="sort:status">Sort: Status (Live first)</option>
                                <option value="sort:league">Sort: League (A–Z)</option>
                              </optgroup>
                              <optgroup label="Filter by Status">
                                <option value="status:LIVE">Status: Live / In-Play</option>
                                <option value="status:SCHEDULED">Status: Upcoming</option>
                                <option value="status:FINISHED">Status: Finished (FT)</option>
                              </optgroup>
                              {leagueFilterOptions.length > 0 && (
                                <optgroup label="Filter by League">
                                  {leagueFilterOptions.map((comp) => (
                                    <option key={comp} value={`league:${comp}`}>
                                      {comp}
                                    </option>
                                  ))}
                                </optgroup>
                              )}
                            </select>
                            <button
                              type="button"
                              onClick={() => void loadUpcomingFixtures(true)}
                              disabled={slateLoading}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline disabled:opacity-50 dark:text-emerald-400"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${slateLoading ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              Refresh
                            </button>
                          </div>
                        </div>

                        {shownUpcoming.length > 0 ? (
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {shownUpcoming.slice(0, 8).map((fix, idx) => (
                              <button
                                key={`${fix.homeTeam}-${fix.awayTeam}-${idx}`}
                                type="button"
                                disabled={sending}
                                onClick={() =>
                                  handlePredictMatch(fix.homeTeam, fix.awayTeam, fix.competition)
                                }
                                className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-left transition-colors hover:border-emerald-600 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:hover:border-emerald-500"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <TeamCrest
                                      src={fix.homeCrestUrl}
                                      teamName={fix.homeTeam}
                                      size="xs"
                                    />
                                    <span className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                      {fix.homeTeam} vs {fix.awayTeam}
                                    </span>
                                    <TeamCrest
                                      src={fix.awayCrestUrl}
                                      teamName={fix.awayTeam}
                                      size="xs"
                                    />
                                  </div>
                                  <div className="truncate text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                                    {fix.competition} · {formatFixtureKickoff(fix.utcDate, fix.status, fix.score)}
                                    {fix.data_source ? ` · ${fix.data_source}` : ''}
                                  </div>
                                </div>
                                <span className="shrink-0 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                                  Analyze →
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3 py-2.5 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-400">
                            {mergedUpcoming.length === 0
                              ? `No verified fixtures available (${slateStatus || 'NO_DATA'}). Refresh to query live providers or check SQLite history.`
                              : 'No fixtures match the active filter.'}
                          </div>
                        )}
                      </div>

                      {/* Quick Link to Unified Archive & History Hub */}
                      <div className="pt-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div>
                          <div className="font-semibold text-slate-800 dark:text-slate-100">
                            Verified Archive &amp; League History Data
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Review settled picks, empirical hit rates, and SQLite CSV ingestion inside the Archive tab.
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab('archive')}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          <Archive className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                          Open Archive Hub →
                        </button>
                      </div>
                    </section>
                  )}
                </div>

                <div ref={threadEndRef} />
              </div>
            </div>

            {/* Sticky Bottom Prediction Bar (Shown after conversation starts) */}
            {messages.length > 0 && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingScreenshot(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  setIsDraggingScreenshot(false);
                }}
                onDrop={handleScreenshotDrop}
                className={`apex-glass-bar sticky bottom-0 z-20 pb-safe border-t px-4 py-3 sm:px-6 sm:py-3.5 transition-colors ${
                  isDraggingScreenshot
                    ? 'border-emerald-500 bg-emerald-50/40 dark:bg-emerald-950/30'
                    : 'border-slate-200 dark:border-slate-800/80'
                }`}
              >
                <div className="mx-auto w-full max-w-3xl space-y-2">
                  {(isListening || voiceError) && (
                    <div
                      className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-1.5 text-xs ${
                        voiceError
                          ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                      }`}
                    >
                      <span className="truncate font-medium">
                        {voiceError
                          ? voiceError
                          : voiceInterim
                            ? `Voice Input · "${voiceInterim}"`
                            : 'Voice Input active · Speak teams or question...'}
                      </span>
                      {voiceError ? (
                        <button
                          type="button"
                          onClick={() => setVoiceError(null)}
                          className="shrink-0 font-semibold underline hover:no-underline"
                        >
                          Dismiss
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={stopVoiceInput}
                          className="shrink-0 font-semibold underline hover:no-underline"
                        >
                          Done
                        </button>
                      )}
                    </div>
                  )}

                  {pendingScreenshot && (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 dark:border-emerald-800/70 dark:bg-emerald-950/35">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <img
                          src={pendingScreenshot.previewUrl}
                          alt={pendingScreenshot.fileName}
                          referrerPolicy="no-referrer"
                          className="h-10 w-14 shrink-0 rounded border border-slate-200 object-cover bg-slate-900 dark:border-slate-700"
                        />
                        <span className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                          {pendingScreenshot.fileName}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPendingScreenshot(null)}
                        aria-label="Remove screenshot"
                        className="text-slate-500 hover:text-rose-600 dark:text-slate-400"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handlePrimarySubmit();
                    }}
                    className="flex w-full items-end gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => screenshotInputRef.current?.click()}
                      disabled={sending}
                      aria-label="Upload or paste match screenshot"
                      title="Upload or paste match screenshot (PNG, JPEG, WEBP, HEIC)"
                      className="inline-flex h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40 shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <ImagePlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      <span className="hidden sm:inline">Screenshot</span>
                    </button>

                    <textarea
                      ref={queryInputRef}
                      rows={1}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onPaste={handleTextareaPaste}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handlePrimarySubmit();
                        }
                      }}
                      placeholder="Enter fixture or paste screenshot (Ctrl+V)..."
                      className="max-h-32 min-h-[44px] flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-slate-900"
                    />

                    <button
                      type="submit"
                      disabled={sending || (!input.trim() && !pendingScreenshot)}
                      className="inline-flex h-[44px] items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      <span>{sending ? 'Verifying...' : 'Analyze & Verify'}</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </form>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Consolidated Tools & Workspace Drawer (All Non-Chat Views, Companion, Filters & Custom Lookup in One Place) */}
      {toolsOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end overscroll-y-contain bg-slate-950/50"
          onClick={() => setToolsOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Workspace and Matchday Tools"
        >
          <aside
            className="app-container apex-glass-card flex h-full w-full max-w-lg flex-col border-l border-slate-200 shadow-2xl dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Drawer Header */}
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <div>
                <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
                  Tools &amp; Workspace
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Views, standings, saved picks &amp; search filters
                </p>
              </div>
              <button
                type="button"
                onClick={() => setToolsOpen(false)}
                aria-label="Close tools drawer"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Drawer Section Switcher */}
            <div className="border-b border-slate-200 px-5 py-2.5 dark:border-slate-800">
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                <button
                  type="button"
                  onClick={() => setDrawerSection('workspace')}
                  className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    drawerSection === 'workspace'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Workspace
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerSection('companion')}
                  className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    drawerSection === 'companion'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Companion
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerSection('filters')}
                  className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    drawerSection === 'filters'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  Filters
                </button>
              </div>
            </div>

            {/* Drawer Content */}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-4 sm:p-5 space-y-5 pb-safe">
              {drawerSection === 'workspace' && (
                <>
                  {/* Views Grid */}
                  <section className="space-y-3">
                    <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Core Workspace
                    </h3>
                    <div className="grid grid-cols-2 gap-2">
                      {WORKSPACE_VIEWS.filter((v) => !v.devOnly).map((view) => {
                        const Icon = view.icon;
                        const isActive = activeTab === view.id;
                        return (
                          <button
                            key={view.id}
                            type="button"
                            onClick={() => {
                              setActiveTab(view.id);
                              setToolsOpen(false);
                            }}
                            className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors ${
                              isActive
                                ? 'border-emerald-600 bg-emerald-50/70 text-emerald-950 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-100'
                                : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                            }`}
                          >
                            <Icon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                            <div className="text-xs font-semibold">{view.label}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {view.description}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="pt-1">
                      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs font-medium text-slate-700 select-none dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300">
                        <span>Show Developer &amp; Lab Tools</span>
                        <input
                          type="checkbox"
                          checked={showDevTools}
                          onChange={(e) => setShowDevTools(e.target.checked)}
                          className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-600"
                        />
                      </label>
                    </div>

                    {showDevTools && (
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        {WORKSPACE_VIEWS.filter((v) => v.devOnly).map((view) => {
                          const Icon = view.icon;
                          const isActive = activeTab === view.id;
                          return (
                            <button
                              key={view.id}
                              type="button"
                              onClick={() => {
                                setActiveTab(view.id);
                                setToolsOpen(false);
                              }}
                              className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors ${
                                isActive
                                  ? 'border-emerald-600 bg-emerald-50/70 text-emerald-950 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-100'
                                  : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                              }`}
                            >
                              <Icon className="h-4 w-4 text-slate-500 dark:text-slate-400" aria-hidden="true" />
                              <div className="text-xs font-semibold">{view.label}</div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {view.description}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Custom Match Predictor Form */}
                  <section className="space-y-2.5 border-t border-slate-200 pt-5 dark:border-slate-800">
                    <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Custom Fixture Lookup
                    </h3>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handlePredictMatch(
                          homeInput,
                          awayInput,
                          leagueInput,
                          selectedCatalogMarketName || undefined,
                        );
                      }}
                      className="space-y-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          aria-label="Home team"
                          value={homeInput}
                          onChange={(e) => setHomeInput(e.target.value)}
                          placeholder="Home team"
                          className="h-10 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                        />
                        <button
                          type="button"
                          aria-label="Swap home and away teams"
                          onClick={() => {
                            setHomeInput(awayInput);
                            setAwayInput(homeInput);
                          }}
                          className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <input
                          type="text"
                          aria-label="Away team"
                          value={awayInput}
                          onChange={(e) => setAwayInput(e.target.value)}
                          placeholder="Away team"
                          className="h-10 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] dark:border-slate-700 dark:bg-slate-800/70">
                        <select
                          aria-label="Fixture target market"
                          value={selectedCatalogMarketName || 'AUTO'}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSelectedCatalogMarketName(val === 'AUTO' ? null : val);
                          }}
                          className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                        >
                          <option value="AUTO">Auto — Best Stat-Backed Market</option>
                          {catalogGroups.map((cat) => (
                            <optgroup key={cat.id} label={`${cat.shortName} (${cat.markets.length})`}>
                              {cat.markets.map((mkt) => (
                                <option key={mkt.id} value={mkt.name}>
                                  {mkt.name}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        <div className="flex items-center gap-2 shrink-0">
                          {selectedCatalogMarketName && (
                            <button
                              type="button"
                              onClick={() => setSelectedCatalogMarketName(null)}
                              className="font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                            >
                              Auto
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTab('markets');
                              setToolsOpen(false);
                            }}
                            className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                          >
                            Browse 220
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <select
                          aria-label="Competition"
                          value={leagueInput}
                          onChange={(e) => setLeagueInput(e.target.value)}
                          className="h-10 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                        >
                          {LEAGUE_OPTIONS.map((comp) => (
                            <option key={comp} value={comp}>
                              {comp}
                            </option>
                          ))}
                        </select>
                        <button
                          type="submit"
                          disabled={sending || !homeInput.trim() || !awayInput.trim()}
                          className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
                        >
                          Predict
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </form>
                  </section>

                  {/* Account */}
                  <section className="space-y-2.5 border-t border-slate-200 pt-5 dark:border-slate-800">
                    <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Account &amp; Sync
                    </h3>
                    {user ? (
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                        <div className="flex items-center gap-2 min-w-0">
                          <UserCheck className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                              {user.displayName || user.email || 'Signed in'}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {savedPredictions.length} saved picks
                              {firestoreSavedCount !== null ? ` · ${firestoreSavedCount} synced` : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={logout}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                        >
                          <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                          Sign out
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={authLoading}
                        onClick={signInWithGoogle}
                        className="w-full rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      >
                        Sign in with Google
                      </button>
                    )}
                  </section>

                  <PWAInstallBanner variant="drawer" />
                </>
              )}

              {drawerSection === 'companion' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                    <button
                      type="button"
                      onClick={() => setRailView('standings')}
                      className={`rounded-md px-2 py-1.5 text-xs font-medium ${
                        railView === 'standings'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      Standings
                    </button>
                    <button
                      type="button"
                      onClick={() => setRailView('saved')}
                      className={`rounded-md px-2 py-1.5 text-xs font-medium tabular-nums ${
                        railView === 'saved'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      Saved{user ? ` (${savedPredictions.length})` : ''}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRailView('trace')}
                      className={`rounded-md px-2 py-1.5 text-xs font-medium ${
                        railView === 'trace'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      Evidence
                    </button>
                  </div>

                  {railView === 'saved' ? (
                    <div className="space-y-3">
                      {!user ? (
                        <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center space-y-3 dark:border-slate-700">
                          <Bookmark className="mx-auto h-5 w-5 text-slate-400" aria-hidden="true" />
                          <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                            Sign in with Google to save match predictions and revisit your analyzed cards.
                          </p>
                          <button
                            type="button"
                            onClick={signInWithGoogle}
                            className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                          >
                            Sign in with Google
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900 dark:text-white">
                              Saved Predictions
                            </span>
                            <button
                              type="button"
                              onClick={() => void fetchSavedPredictions()}
                              disabled={savedLoading}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${savedLoading ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              Refresh
                            </button>
                          </div>

                          {savedError && (
                            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                              {savedError}
                            </div>
                          )}

                          {savedPredictions.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center dark:border-slate-700">
                              <p className="text-xs text-slate-500 dark:text-slate-400">
                                No saved picks yet.
                              </p>
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              {savedPredictions.map((item) => (
                                <div
                                  key={item.id}
                                  className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5 dark:border-slate-800 dark:bg-slate-900"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <button
                                      type="button"
                                      onClick={() => handleOpenSavedPrediction(item)}
                                      className="text-left min-w-0 flex-1 hover:underline"
                                    >
                                      <div className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                        {item.matchTitle}
                                      </div>
                                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                        {item.competition} · {item.kickoff}
                                      </div>
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`Remove ${item.matchTitle}`}
                                      onClick={() => void handleDeleteSavedPrediction(item.id)}
                                      className="rounded p-1 text-slate-400 hover:text-rose-600 shrink-0"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                    </button>
                                  </div>
                                  <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-100 dark:border-slate-800 tabular-nums">
                                    <span className="font-semibold text-emerald-700 dark:text-emerald-400 truncate">
                                      {item.bestPick}
                                    </span>
                                    <span className="font-mono text-slate-500 dark:text-slate-400 shrink-0">
                                      {item.confidence || item.riskLevel}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ) : !inspectedMessage ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center dark:border-slate-700">
                      <Trophy className="mx-auto h-5 w-5 text-slate-400" aria-hidden="true" />
                      <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                        Run a match prediction in chat to inspect league standings and verified data sources here.
                      </p>
                    </div>
                  ) : railView === 'standings' ? (
                    (() => {
                      const { league, homeTeam, awayTeam } =
                        extractMatchContextParams(inspectedMessage);
                      const standingsData = standingsByMsgId[inspectedMessage.id];

                      if (!league && !homeTeam && !awayTeam) {
                        return (
                          <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center dark:border-slate-700">
                            <Trophy className="mx-auto h-5 w-5 text-slate-400" aria-hidden="true" />
                            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                              Predict a football fixture to inspect top-10 league standings.
                            </p>
                          </div>
                        );
                      }

                      if (standingsLoading && !standingsData) {
                        return (
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            Loading league standings...
                          </div>
                        );
                      }

                      return (
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                {standingsData?.league || league || `${homeTeam} League`}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {standingsData
                                  ? `${standingsData.source} · ${standingsData.cached ? 'Cached' : 'Live'}`
                                  : 'Top 10 table'}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void fetchStandingsForMessage(inspectedMessage, true)}
                              disabled={standingsLoading}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${standingsLoading ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              Refresh
                            </button>
                          </div>

                          {standingsError && (
                            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                              {standingsError}
                            </div>
                          )}

                          {standingsData?.rows && standingsData.rows.length > 0 ? (
                            <div className="overflow-x-auto overscroll-contain rounded-xl border border-slate-200 dark:border-slate-800">
                              <table className="w-full border-collapse text-xs">
                                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800">
                                  <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 dark:border-slate-700 dark:text-slate-300">
                                    <th className="py-2 pl-3 pr-1.5 text-left font-medium w-7">#</th>
                                    <th className="py-2 px-1.5 text-left font-medium">Club</th>
                                    <th className="py-2 px-1.5 text-right font-medium">P</th>
                                    <th className="py-2 px-1.5 text-right font-medium">GD</th>
                                    <th className="py-2 pl-1.5 pr-3 text-right font-medium">Pts</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                                  {standingsData.rows.map((row) => (
                                    <tr
                                      key={`${row.position}-${row.team}`}
                                      className={
                                        row.isAnalyzedTeam
                                          ? 'bg-emerald-50/70 font-semibold text-slate-900 dark:bg-emerald-950/40 dark:text-emerald-200'
                                          : 'text-slate-700 dark:text-slate-300'
                                      }
                                    >
                                      <td className="py-2 pl-3 pr-1.5 font-mono text-[11px] text-slate-500">
                                        {row.position}
                                      </td>
                                      <td className="max-w-[140px] truncate py-2 px-1.5">
                                        {row.team}
                                      </td>
                                      <td className="py-2 px-1.5 text-right font-mono text-[11px]">
                                        {row.played ?? '—'}
                                      </td>
                                      <td className="py-2 px-1.5 text-right font-mono text-[11px]">
                                        {row.goalDifference === null
                                          ? '—'
                                          : row.goalDifference > 0
                                            ? `+${row.goalDifference}`
                                            : row.goalDifference}
                                      </td>
                                      <td className="py-2 pl-1.5 pr-3 text-right font-mono font-semibold">
                                        {row.points}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            standingsData && (
                              <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-900">
                                {standingsData.limitations?.[0] ||
                                  'Top-10 standings could not be verified for this league.'}
                              </div>
                            )
                          )}
                        </div>
                      );
                    })()
                  ) : (
                    (() => {
                      const traceList = inspectedMessage.toolTrace ?? [];
                      const sourcesCount = inspectedMessage.sources?.length ?? 0;
                      const totalTraceMs = traceList.reduce(
                        (sum, item) => sum + (item.cached ? 0 : item.latencyMs || 0),
                        0,
                      );
                      const inspectedTitle = inspectedMessage.predictionCard
                        ? `${inspectedMessage.predictionCard.homeTeam.name} vs ${inspectedMessage.predictionCard.awayTeam.name}`
                        : inspectedMessage.matchContext?.homeTeam &&
                            inspectedMessage.matchContext?.awayTeam
                          ? `${inspectedMessage.matchContext.homeTeam} vs ${inspectedMessage.matchContext.awayTeam}`
                          : 'Latest Response';

                      return (
                        <div className="space-y-3">
                          {/* Compact Inspected Context + Metrics Strip */}
                          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-800/50">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                {inspectedTitle}
                              </span>
                              {inspectedMessage.evidenceGate?.confidenceScore !== undefined && (
                                <span className="shrink-0 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                                  {inspectedMessage.evidenceGate.confidenceScore}% conf
                                </span>
                              )}
                            </div>
                            <div className="mt-2 grid grid-cols-3 gap-1.5 text-center tabular-nums">
                              <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
                                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Sources
                                </div>
                                <div className="font-mono text-xs font-semibold text-slate-900 dark:text-white">
                                  {sourcesCount}
                                </div>
                              </div>
                              <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
                                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Tool Calls
                                </div>
                                <div className="font-mono text-xs font-semibold text-slate-900 dark:text-white">
                                  {traceList.length}
                                </div>
                              </div>
                              <div className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
                                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Latency
                                </div>
                                <div className="font-mono text-xs font-semibold text-slate-900 dark:text-white">
                                  {totalTraceMs > 0 ? `${totalTraceMs}ms` : 'Cached'}
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Evidence Sub-Tab Switcher so heavy logs/JSON never push content out of view */}
                          <div className="grid grid-cols-3 gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1 dark:border-slate-800 dark:bg-slate-950">
                            <button
                              type="button"
                              onClick={() => setEvidenceTab('overview')}
                              className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                                evidenceTab === 'overview'
                                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                              }`}
                            >
                              Facts &amp; Sources
                            </button>
                            <button
                              type="button"
                              onClick={() => setEvidenceTab('trace')}
                              className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors tabular-nums ${
                                evidenceTab === 'trace'
                                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                              }`}
                            >
                              Tool Logs ({traceList.length})
                            </button>
                            <button
                              type="button"
                              onClick={() => setEvidenceTab('json')}
                              className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                                evidenceTab === 'json'
                                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                              }`}
                            >
                              JSON
                            </button>
                          </div>

                          {evidenceTab === 'overview' && (
                            <div className="space-y-3">
                              {!inspectedMessage.evidenceGate && sourcesCount === 0 ? (
                                <div className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                                  No web sources or evidence checks were attached to this response.
                                </div>
                              ) : (
                                <EvidenceInspectorPanel
                                  answerText={inspectedMessage.text}
                                  sources={inspectedMessage.sources}
                                  evidenceGate={inspectedMessage.evidenceGate}
                                  historicalRecall={inspectedMessage.historicalRecall}
                                  cacheKey={inspectedMessage.cacheKey}
                                  defaultExpanded={true}
                                  compact={true}
                                />
                              )}
                            </div>
                          )}

                          {evidenceTab === 'trace' && (
                            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
                              <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] dark:border-slate-800 dark:bg-slate-900">
                                <span className="font-semibold text-slate-700 dark:text-slate-200">
                                  Execution Trace ({traceList.length})
                                </span>
                                <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                                  {totalTraceMs > 0 ? `${totalTraceMs} ms total` : 'All cached'}
                                </span>
                              </div>

                              {traceList.length === 0 ? (
                                <div className="p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                                  No tool trace calls recorded for this turn.
                                </div>
                              ) : (
                                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                                  {traceList.map((trace, tIdx) => {
                                    const argsEntries = Object.entries(trace.args || {});
                                    return (
                                      <div
                                        key={tIdx}
                                        className="p-3 text-xs space-y-1.5 tabular-nums"
                                      >
                                        <div className="flex items-center justify-between gap-2">
                                          <div className="flex items-center gap-1.5 min-w-0">
                                            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded bg-slate-100 px-1 font-mono text-[10px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                                              {tIdx + 1}
                                            </span>
                                            <span className="truncate font-mono font-semibold text-slate-900 dark:text-white">
                                              {trace.tool}
                                            </span>
                                          </div>
                                          <span
                                            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                              trace.cached
                                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                                            }`}
                                          >
                                            {trace.cached ? 'Cached' : `${trace.latencyMs} ms`}
                                          </span>
                                        </div>

                                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                                          <span>
                                            Engine:{' '}
                                            <strong className="capitalize text-slate-700 dark:text-slate-200">
                                              {trace.provider}
                                            </strong>
                                          </span>
                                          <span>{trace.sourceCount} sources</span>
                                        </div>

                                        {argsEntries.length > 0 && (
                                          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-100 bg-slate-50 px-2.5 py-1.5 font-mono text-[10px] leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
                                            {JSON.stringify(trace.args, null, 2)}
                                          </pre>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}

                          {evidenceTab === 'json' && (
                            <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
                              <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] dark:border-slate-800 dark:bg-slate-900">
                                <span className="font-semibold text-slate-700 dark:text-slate-200">
                                  Structured Output
                                </span>
                                {inspectedMessage.predictionJson && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      try {
                                        await navigator.clipboard.writeText(
                                          JSON.stringify(inspectedMessage.predictionJson, null, 2),
                                        );
                                        setCopiedJson(true);
                                        setTimeout(() => setCopiedJson(false), 1800);
                                      } catch {
                                        // ignore clipboard restrictions
                                      }
                                    }}
                                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                                  >
                                    {copiedJson ? (
                                      <>
                                        <Check className="h-3 w-3 text-emerald-600" aria-hidden="true" />
                                        Copied
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="h-3 w-3" aria-hidden="true" />
                                        Copy JSON
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                              {inspectedMessage.predictionJson ? (
                                <pre className="max-h-[360px] overflow-auto whitespace-pre-wrap bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                                  {JSON.stringify(inspectedMessage.predictionJson, null, 2)}
                                </pre>
                              ) : (
                                <div className="p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                                  No structured JSON payload available for this response.
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()
                  )}
                </div>
              )}

              {drawerSection === 'filters' && (
                <div className="space-y-4 text-xs">
                  <div className="space-y-1.5">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300">
                      Search Mode
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {SEARCH_PRESET_OPTIONS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => {
                            setSearchPreset(preset.id);
                            if (preset.id === 'academic' || preset.id === 'code') {
                              setChatMode('general');
                            }
                          }}
                          className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            searchPreset === preset.id
                              ? 'border-emerald-600 bg-emerald-600 text-white'
                              : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 block">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Recency
                      </span>
                      <select
                        value={timeRange}
                        onChange={(e) => setTimeRange(e.target.value)}
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      >
                        {RECENCY_FILTER_OPTIONS.map((opt) => (
                          <option key={opt.value || 'any'} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1 block">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Assistant Mode
                      </span>
                      <select
                        value={chatMode}
                        onChange={(e) =>
                          setChatMode(e.target.value as 'auto' | 'general' | 'football')
                        }
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      >
                        <option value="football">Football Predictor</option>
                        <option value="auto">Auto</option>
                        <option value="general">General Web</option>
                      </select>
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 block">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Search Engine
                      </span>
                      <select
                        value={provider}
                        onChange={(e) => setProvider(e.target.value)}
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      >
                        <option value="auto">Auto Primary</option>
                        <option value="duckduckgo">DuckDuckGo</option>
                        <option value="google_news_rss">Google News RSS</option>
                        <option value="searxng">SearXNG</option>
                        <option value="tavily">Tavily</option>
                        <option value="serper">Serper</option>
                      </select>
                    </label>

                    <label className="space-y-1 block">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Scan Depth
                      </span>
                      <select
                        value={deepSearchMode}
                        onChange={(e) =>
                          setDeepSearchMode(e.target.value as 'auto' | 'always' | 'fast')
                        }
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      >
                        <option value="auto">Auto</option>
                        <option value="always">Deep Scan Always</option>
                        <option value="fast">Fast Snippet</option>
                      </select>
                    </label>
                  </div>

                  <label className="space-y-1 block">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Include Domains
                    </span>
                    <input
                      type="text"
                      value={includeDomainsInput}
                      onChange={(e) => setIncludeDomainsInput(e.target.value)}
                      placeholder="e.g. fbref.com, sofascore.com"
                      className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Exclude Domains
                    </span>
                    <input
                      type="text"
                      value={excludeDomainsInput}
                      onChange={(e) => setExcludeDomainsInput(e.target.value)}
                      placeholder="e.g. reddit.com"
                      className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-slate-700 dark:text-slate-300 select-none">
                    <input
                      type="checkbox"
                      checked={bypassCache}
                      onChange={(e) => setBypassCache(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-600"
                    />
                    Force fresh web lookup (bypass cache)
                  </label>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Mobile Bottom 5-Tab Bar (Hidden when bottom chat composer is active to keep sticky height <= 15%) */}
      {(activeTab !== 'chat' || messages.length === 0) && (
        <nav
          aria-label="Mobile workspace navigation"
          className="sm:hidden fixed bottom-0 left-0 right-0 z-30 pb-safe apex-glass-bar border-t border-slate-200 dark:border-slate-800/80"
        >
          <div className="grid grid-cols-5 h-12">
            {PRIMARY_NAV_TABS.map((nav) => {
              const Icon = nav.icon;
              const isActive = activeTab === nav.id;
              return (
                <button
                  key={nav.id}
                  type="button"
                  onClick={() => setActiveTab(nav.id)}
                  className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold transition-colors ${
                    isActive
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  <div className="relative inline-flex items-center">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                    {nav.id === 'slips' && stagedZmwLegs.length > 0 && (
                      <span className="ml-0.5 font-mono text-[9px] font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                        {stagedZmwLegs.length}
                      </span>
                    )}
                  </div>
                  <span>{nav.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      <SettlementAlertToast
        onOpenArchive={() => setActiveTab('archive')}
        onOpenSlips={() => setActiveTab('slips')}
      />
      <PWAUpdateBanner queueRunning={screenshotStreaming || sending} />
    </div>
  );
}
