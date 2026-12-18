import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthorizedScope,
  ChainOfCustodyRecord,
  CyberAssessmentReport,
  CyberGovernanceState,
  EvolutionRecord,
  EvolutionSnapshot,
  FeedbackRecord,
  ForecastRecord,
  HumanSocialQualityMetrics,
  HumanUserProfile,
  IocIndicator,
  LearningProposal,
  MemoryRecord,
  PhoenixRetentionPolicy,
  RecoveryCase,
  RecoveryHistoryEntry,
  RegisteredRecoveryAccount,
  YaraRuleSpec,
} from '../types.ts';
import {
  decryptRecoveryPayload,
  encryptRecoveryPayload,
  type EncryptedVaultEnvelope,
} from '../security.ts';
import type { MemoryStore } from '../modules/memory.ts';
import type { EvolutionStore } from '../modules/evolution.ts';

function ensureParentDir(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readJsonArray<T>(filePath: string): T[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeJsonArray<T>(filePath: string, items: T[]): void {
  ensureParentDir(filePath);
  fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf-8');
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2)
  );
}

export function isMemoryExpired(rec: MemoryRecord, nowMs = Date.now()): boolean {
  if (!rec.expiresAt) return false;
  const exp = Date.parse(rec.expiresAt);
  return Number.isFinite(exp) && nowMs > exp;
}

export function scoreMemoryRelevance(
  rec: MemoryRecord,
  queryTokens: Set<string>,
  queryEmbedding: number[] | undefined,
  sessionId?: string
): { score: number; matched: boolean } {
  if (isMemoryExpired(rec)) {
    return { score: 0, matched: false };
  }

  const recTokens = tokenize(`${rec.content} ${rec.tags.join(' ')} ${rec.category}`);
  let overlap = 0;
  for (const token of queryTokens) {
    if (recTokens.has(token)) overlap += 1;
  }

  const lexicalScore = queryTokens.size > 0 ? overlap / Math.sqrt(queryTokens.size) : 0;
  const vectorScore =
    queryEmbedding && rec.embedding ? Math.max(0, cosineSimilarity(queryEmbedding, rec.embedding)) : 0;

  const ageHours = Math.max(0, (Date.now() - Date.parse(rec.createdAt)) / 3_600_000);
  const recencyDecay = 1 / (1 + ageHours / 168); // 7-day half-life
  const sessionBoost = sessionId && rec.sessionId === sessionId ? 0.35 : 0;
  const categoryBoost =
    rec.category === 'preference' || rec.category === 'project' || rec.category === 'knowledge'
      ? 0.12
      : 0;

  const totalScore =
    vectorScore * 0.65 +
    lexicalScore * 0.35 +
    rec.importance * 0.25 * recencyDecay +
    sessionBoost +
    categoryBoost;

  const matched =
    vectorScore >= 0.45 ||
    overlap > 0 ||
    Boolean(sessionId && rec.sessionId === sessionId) ||
    rec.category === 'working';

  return { score: totalScore, matched };
}

/**
 * File-backed persistent MemoryStore using hybrid vector + lexical + recency scoring,
 * supporting versioning updates and TTL expiration pruning.
 */
export class JsonFileMemoryStore implements MemoryStore {
  private readonly filePath: string;
  private records: MemoryRecord[];

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.records = readJsonArray<MemoryRecord>(this.filePath).map((r) => ({
      ...r,
      version: r.version ?? 1,
    }));
  }

  add(record: MemoryRecord): MemoryRecord {
    this.records.unshift(record);
    writeJsonArray(this.filePath, this.records);
    return record;
  }

  update(updated: MemoryRecord): MemoryRecord | null {
    const idx = this.records.findIndex((r) => r.id === updated.id);
    if (idx < 0) return null;
    this.records[idx] = updated;
    writeJsonArray(this.filePath, this.records);
    return updated;
  }

  query(
    queryText: string,
    options: { limit?: number; sessionId?: string; ownerUserId?: string; queryEmbedding?: number[] } = {}
  ): MemoryRecord[] {
    const limit = options.limit ?? 8;
    const queryTokens = tokenize(queryText);

    return this.records
      .filter((rec) =>
        options.ownerUserId ? rec.ownerUserId === options.ownerUserId : !rec.ownerUserId
      )
      .map((rec) => ({
        rec,
        ...scoreMemoryRelevance(rec, queryTokens, options.queryEmbedding, options.sessionId),
      }))
      .filter((item) => item.matched)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.rec);
  }

  list(): MemoryRecord[] {
    return [...this.records];
  }

  remove(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length < before) {
      writeJsonArray(this.filePath, this.records);
      return true;
    }
    return false;
  }

  pruneExpired(nowMs = Date.now()): number {
    const before = this.records.length;
    this.records = this.records.filter((r) => !isMemoryExpired(r, nowMs));
    const removed = before - this.records.length;
    if (removed > 0) {
      writeJsonArray(this.filePath, this.records);
    }
    return removed;
  }

  clear(): void {
    this.records = [];
    writeJsonArray(this.filePath, this.records);
  }
}

/**
 * File-backed persistent EvolutionStore with versioned snapshots for controlled rollback.
 */
export class JsonFileEvolutionStore implements EvolutionStore {
  private readonly filePath: string;
  private readonly snapshotPath: string;
  private rules: EvolutionRecord[];
  private snapshots: EvolutionSnapshot[];

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.snapshotPath = path.join(path.dirname(this.filePath), 'evolution-snapshots.json');
    this.rules = readJsonArray<EvolutionRecord>(this.filePath);
    this.snapshots = readJsonArray<EvolutionSnapshot>(this.snapshotPath);
  }

  list(): EvolutionRecord[] {
    return [...this.rules];
  }

  saveAll(rules: EvolutionRecord[]): void {
    this.rules = [...rules];
    writeJsonArray(this.filePath, this.rules);
  }

  listSnapshots(): EvolutionSnapshot[] {
    return [...this.snapshots];
  }

  saveSnapshots(snapshots: EvolutionSnapshot[]): void {
    this.snapshots = [...snapshots];
    writeJsonArray(this.snapshotPath, this.snapshots);
  }
}

export interface ForecastStore {
  list(): ForecastRecord[];
  saveAll(records: ForecastRecord[]): void;
}

export class InMemoryForecastStore implements ForecastStore {
  private records: ForecastRecord[] = [];
  list(): ForecastRecord[] {
    return [...this.records];
  }
  saveAll(records: ForecastRecord[]): void {
    this.records = [...records];
  }
}

export class JsonFileForecastStore implements ForecastStore {
  private readonly filePath: string;
  private records: ForecastRecord[];

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.records = readJsonArray<ForecastRecord>(this.filePath);
  }

  list(): ForecastRecord[] {
    return [...this.records];
  }

  saveAll(records: ForecastRecord[]): void {
    this.records = [...records];
    writeJsonArray(this.filePath, this.records);
  }
}

export interface LearningStore {
  listProposals(): LearningProposal[];
  saveProposals(proposals: LearningProposal[]): void;
  listFeedback(): FeedbackRecord[];
  saveFeedback(feedback: FeedbackRecord[]): void;
}

export class InMemoryLearningStore implements LearningStore {
  private proposals: LearningProposal[] = [];
  private feedback: FeedbackRecord[] = [];

  listProposals(): LearningProposal[] {
    return [...this.proposals];
  }
  saveProposals(proposals: LearningProposal[]): void {
    this.proposals = [...proposals];
  }
  listFeedback(): FeedbackRecord[] {
    return [...this.feedback];
  }
  saveFeedback(feedback: FeedbackRecord[]): void {
    this.feedback = [...feedback];
  }
}

export class JsonFileLearningStore implements LearningStore {
  private readonly proposalsPath: string;
  private readonly feedbackPath: string;
  private proposals: LearningProposal[];
  private feedback: FeedbackRecord[];

  constructor(baseDir: string) {
    const resolvedDir = path.resolve(baseDir);
    this.proposalsPath = path.join(resolvedDir, 'learning-proposals.json');
    this.feedbackPath = path.join(resolvedDir, 'learning-feedback.json');
    this.proposals = readJsonArray<LearningProposal>(this.proposalsPath);
    this.feedback = readJsonArray<FeedbackRecord>(this.feedbackPath);
  }

  listProposals(): LearningProposal[] {
    return [...this.proposals];
  }
  saveProposals(proposals: LearningProposal[]): void {
    this.proposals = [...proposals];
    writeJsonArray(this.proposalsPath, this.proposals);
  }
  listFeedback(): FeedbackRecord[] {
    return [...this.feedback];
  }
  saveFeedback(feedback: FeedbackRecord[]): void {
    this.feedback = [...feedback];
    writeJsonArray(this.feedbackPath, this.feedback);
  }
}

export interface CyberStore {
  listIocs(): IocIndicator[];
  saveIocs(iocs: IocIndicator[]): void;
  listScopes(): AuthorizedScope[];
  saveScopes(scopes: AuthorizedScope[]): void;
  listCustody(): ChainOfCustodyRecord[];
  saveCustody(records: ChainOfCustodyRecord[]): void;
  listReports(): CyberAssessmentReport[];
  saveReports(reports: CyberAssessmentReport[]): void;
  listYaraRules?(): YaraRuleSpec[];
  saveYaraRules?(rules: YaraRuleSpec[]): void;
  getGovernanceState?(): Partial<CyberGovernanceState> | null;
  saveGovernanceState?(state: Partial<CyberGovernanceState>): void;
}

export class InMemoryCyberStore implements CyberStore {
  private iocs: IocIndicator[] = [];
  private scopes: AuthorizedScope[] = [];
  private custody: ChainOfCustodyRecord[] = [];
  private reports: CyberAssessmentReport[] = [];
  private yaraRules: YaraRuleSpec[] = [];
  private governance: Partial<CyberGovernanceState> | null = null;

  listIocs(): IocIndicator[] {
    return [...this.iocs];
  }
  saveIocs(iocs: IocIndicator[]): void {
    this.iocs = [...iocs];
  }
  listScopes(): AuthorizedScope[] {
    return [...this.scopes];
  }
  saveScopes(scopes: AuthorizedScope[]): void {
    this.scopes = [...scopes];
  }
  listCustody(): ChainOfCustodyRecord[] {
    return [...this.custody];
  }
  saveCustody(records: ChainOfCustodyRecord[]): void {
    this.custody = [...records];
  }
  listReports(): CyberAssessmentReport[] {
    return [...this.reports];
  }
  saveReports(reports: CyberAssessmentReport[]): void {
    this.reports = [...reports];
  }
  listYaraRules(): YaraRuleSpec[] {
    return [...this.yaraRules];
  }
  saveYaraRules(rules: YaraRuleSpec[]): void {
    this.yaraRules = [...rules];
  }
  getGovernanceState(): Partial<CyberGovernanceState> | null {
    return this.governance ? { ...this.governance } : null;
  }
  saveGovernanceState(state: Partial<CyberGovernanceState>): void {
    this.governance = { ...state };
  }
}

export class JsonFileCyberStore implements CyberStore {
  private readonly iocsPath: string;
  private readonly scopesPath: string;
  private readonly custodyPath: string;
  private readonly reportsPath: string;
  private readonly yaraPath: string;
  private readonly governancePath: string;
  private iocs: IocIndicator[];
  private scopes: AuthorizedScope[];
  private custody: ChainOfCustodyRecord[];
  private reports: CyberAssessmentReport[];
  private yaraRules: YaraRuleSpec[];
  private governance: Partial<CyberGovernanceState> | null = null;

  constructor(baseDir: string) {
    const resolvedDir = path.resolve(baseDir);
    this.iocsPath = path.join(resolvedDir, 'cyber-iocs.json');
    this.scopesPath = path.join(resolvedDir, 'cyber-scopes.json');
    this.custodyPath = path.join(resolvedDir, 'cyber-custody.json');
    this.reportsPath = path.join(resolvedDir, 'cyber-reports.json');
    this.yaraPath = path.join(resolvedDir, 'cyber-yara.json');
    this.governancePath = path.join(resolvedDir, 'cyber-governance.json');
    this.iocs = readJsonArray<IocIndicator>(this.iocsPath);
    this.scopes = readJsonArray<AuthorizedScope>(this.scopesPath);
    this.custody = readJsonArray<ChainOfCustodyRecord>(this.custodyPath);
    this.reports = readJsonArray<CyberAssessmentReport>(this.reportsPath);
    this.yaraRules = readJsonArray<YaraRuleSpec>(this.yaraPath);
    try {
      if (fs.existsSync(this.governancePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.governancePath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.governance = parsed as Partial<CyberGovernanceState>;
        }
      }
    } catch {
      this.governance = null;
    }
  }

  listIocs(): IocIndicator[] {
    return [...this.iocs];
  }
  saveIocs(iocs: IocIndicator[]): void {
    this.iocs = [...iocs];
    writeJsonArray(this.iocsPath, this.iocs);
  }
  listScopes(): AuthorizedScope[] {
    return [...this.scopes];
  }
  saveScopes(scopes: AuthorizedScope[]): void {
    this.scopes = [...scopes];
    writeJsonArray(this.scopesPath, this.scopes);
  }
  listCustody(): ChainOfCustodyRecord[] {
    return [...this.custody];
  }
  saveCustody(records: ChainOfCustodyRecord[]): void {
    this.custody = [...records];
    writeJsonArray(this.custodyPath, this.custody);
  }
  listReports(): CyberAssessmentReport[] {
    return [...this.reports];
  }
  saveReports(reports: CyberAssessmentReport[]): void {
    this.reports = [...reports];
    writeJsonArray(this.reportsPath, this.reports);
  }
  listYaraRules(): YaraRuleSpec[] {
    return [...this.yaraRules];
  }
  saveYaraRules(rules: YaraRuleSpec[]): void {
    this.yaraRules = [...rules];
    writeJsonArray(this.yaraPath, this.yaraRules);
  }
  getGovernanceState(): Partial<CyberGovernanceState> | null {
    return this.governance ? { ...this.governance } : null;
  }
  saveGovernanceState(state: Partial<CyberGovernanceState>): void {
    this.governance = { ...state };
    ensureParentDir(this.governancePath);
    fs.writeFileSync(this.governancePath, JSON.stringify(this.governance, null, 2), 'utf-8');
  }
}

export interface HumanProfileStore {
  listProfiles(): HumanUserProfile[];
  saveProfiles(profiles: HumanUserProfile[]): void;
  getQualityMetrics(): HumanSocialQualityMetrics | null;
  saveQualityMetrics(metrics: HumanSocialQualityMetrics): void;
}

export class InMemoryHumanProfileStore implements HumanProfileStore {
  private profiles: HumanUserProfile[] = [];
  private metrics: HumanSocialQualityMetrics | null = null;

  listProfiles(): HumanUserProfile[] {
    return [...this.profiles];
  }
  saveProfiles(profiles: HumanUserProfile[]): void {
    this.profiles = [...profiles];
  }
  getQualityMetrics(): HumanSocialQualityMetrics | null {
    return this.metrics ? { ...this.metrics } : null;
  }
  saveQualityMetrics(metrics: HumanSocialQualityMetrics): void {
    this.metrics = { ...metrics };
  }
}

export class JsonFileHumanProfileStore implements HumanProfileStore {
  private readonly profilesPath: string;
  private readonly metricsPath: string;
  private profiles: HumanUserProfile[];
  private metrics: HumanSocialQualityMetrics | null = null;

  constructor(baseDir: string) {
    const resolvedDir = path.resolve(baseDir);
    this.profilesPath = path.join(resolvedDir, 'human-profiles.json');
    this.metricsPath = path.join(resolvedDir, 'human-quality.json');
    this.profiles = readJsonArray<HumanUserProfile>(this.profilesPath);
    try {
      if (fs.existsSync(this.metricsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.metricsPath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.metrics = parsed as HumanSocialQualityMetrics;
        }
      }
    } catch {
      this.metrics = null;
    }
  }

  listProfiles(): HumanUserProfile[] {
    return [...this.profiles];
  }
  saveProfiles(profiles: HumanUserProfile[]): void {
    this.profiles = [...profiles];
    writeJsonArray(this.profilesPath, this.profiles);
  }
  getQualityMetrics(): HumanSocialQualityMetrics | null {
    return this.metrics ? { ...this.metrics } : null;
  }
  saveQualityMetrics(metrics: HumanSocialQualityMetrics): void {
    this.metrics = { ...metrics };
    ensureParentDir(this.metricsPath);
    fs.writeFileSync(this.metricsPath, JSON.stringify(this.metrics, null, 2), 'utf-8');
  }
}

export interface RecoveryStore {
  listAccounts(): RegisteredRecoveryAccount[];
  saveAccounts(accounts: RegisteredRecoveryAccount[]): void;
  listCases(): RecoveryCase[];
  saveCases(cases: RecoveryCase[]): void;
  listHistory(): RecoveryHistoryEntry[];
  saveHistory(history: RecoveryHistoryEntry[]): void;
  getRetentionPolicy(): PhoenixRetentionPolicy;
  saveRetentionPolicy(policy: PhoenixRetentionPolicy): void;
  pruneExpiredCases(nowMs?: number): number;
  readRawEncryptedEnvelope?(): EncryptedVaultEnvelope | null;
}

const DEFAULT_RECOVERY_RETENTION: PhoenixRetentionPolicy = {
  caseRetentionDays: 90,
  historyRetentionDays: 180,
  encryptAtRest: true,
  encryptionAlgorithm: 'aes-256-gcm',
};

interface RecoveryVaultData {
  accounts: RegisteredRecoveryAccount[];
  cases: RecoveryCase[];
  history: RecoveryHistoryEntry[];
  retentionPolicy: PhoenixRetentionPolicy;
}

export class InMemoryRecoveryStore implements RecoveryStore {
  private accounts: RegisteredRecoveryAccount[] = [];
  private cases: RecoveryCase[] = [];
  private history: RecoveryHistoryEntry[] = [];
  private retentionPolicy: PhoenixRetentionPolicy = { ...DEFAULT_RECOVERY_RETENTION };

  listAccounts(): RegisteredRecoveryAccount[] {
    return [...this.accounts];
  }
  saveAccounts(accounts: RegisteredRecoveryAccount[]): void {
    this.accounts = [...accounts];
  }
  listCases(): RecoveryCase[] {
    return [...this.cases];
  }
  saveCases(cases: RecoveryCase[]): void {
    this.cases = [...cases];
  }
  listHistory(): RecoveryHistoryEntry[] {
    return [...this.history];
  }
  saveHistory(history: RecoveryHistoryEntry[]): void {
    this.history = [...history];
  }
  getRetentionPolicy(): PhoenixRetentionPolicy {
    return { ...this.retentionPolicy };
  }
  saveRetentionPolicy(policy: PhoenixRetentionPolicy): void {
    this.retentionPolicy = { ...policy };
  }
  pruneExpiredCases(nowMs = Date.now()): number {
    const beforeCases = this.cases.length;
    const caseCutoffMs = this.retentionPolicy.caseRetentionDays * 86_400_000;
    this.cases = this.cases.filter((c) => {
      if (c.expiresAt) {
        const exp = Date.parse(c.expiresAt);
        if (Number.isFinite(exp) && nowMs > exp) return false;
      }
      const updated = Date.parse(c.updatedAt);
      if (Number.isFinite(updated) && nowMs - updated > caseCutoffMs) return false;
      return true;
    });
    const histCutoffMs = this.retentionPolicy.historyRetentionDays * 86_400_000;
    this.history = this.history.filter((h) => {
      const ts = Date.parse(h.createdAt);
      return !Number.isFinite(ts) || nowMs - ts <= histCutoffMs;
    });
    this.retentionPolicy.lastPrunedAt = new Date(nowMs).toISOString();
    return beforeCases - this.cases.length;
  }
}

/**
 * File-backed persistent RecoveryStore encrypting all permitted account recovery metadata,
 * cases, and history at rest with AES-256-GCM. Never persists passwords or OTPs.
 */
export class JsonFileRecoveryStore implements RecoveryStore {
  private readonly vaultPath: string;
  private readonly explicitKey?: Buffer;
  private data: RecoveryVaultData;

  constructor(baseDir: string, explicitKey?: Buffer) {
    const resolvedDir = path.resolve(baseDir);
    this.vaultPath = path.join(resolvedDir, 'phoenix-recovery.json');
    this.explicitKey = explicitKey;
    this.data = this.loadVault();
  }

  private loadVault(): RecoveryVaultData {
    const empty: RecoveryVaultData = {
      accounts: [],
      cases: [],
      history: [],
      retentionPolicy: { ...DEFAULT_RECOVERY_RETENTION },
    };
    try {
      if (!fs.existsSync(this.vaultPath)) return empty;
      const raw = fs.readFileSync(this.vaultPath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<EncryptedVaultEnvelope>;
      if (
        parsed &&
        parsed.alg === 'aes-256-gcm' &&
        typeof parsed.iv === 'string' &&
        typeof parsed.tag === 'string' &&
        typeof parsed.ciphertext === 'string'
      ) {
        const dec = decryptRecoveryPayload<Partial<RecoveryVaultData>>(
          parsed as EncryptedVaultEnvelope,
          this.explicitKey
        );
        return {
          accounts: Array.isArray(dec.accounts) ? dec.accounts : [],
          cases: Array.isArray(dec.cases) ? dec.cases : [],
          history: Array.isArray(dec.history) ? dec.history : [],
          retentionPolicy: dec.retentionPolicy ?? { ...DEFAULT_RECOVERY_RETENTION },
        };
      }
      return empty;
    } catch {
      return empty;
    }
  }

  private persist(): void {
    ensureParentDir(this.vaultPath);
    const envelope = encryptRecoveryPayload(this.data, this.explicitKey);
    fs.writeFileSync(this.vaultPath, JSON.stringify(envelope, null, 2), 'utf-8');
  }

  readRawEncryptedEnvelope(): EncryptedVaultEnvelope | null {
    try {
      if (!fs.existsSync(this.vaultPath)) return null;
      return JSON.parse(fs.readFileSync(this.vaultPath, 'utf-8')) as EncryptedVaultEnvelope;
    } catch {
      return null;
    }
  }

  listAccounts(): RegisteredRecoveryAccount[] {
    return [...this.data.accounts];
  }
  saveAccounts(accounts: RegisteredRecoveryAccount[]): void {
    this.data.accounts = [...accounts];
    this.persist();
  }
  listCases(): RecoveryCase[] {
    return [...this.data.cases];
  }
  saveCases(cases: RecoveryCase[]): void {
    this.data.cases = [...cases];
    this.persist();
  }
  listHistory(): RecoveryHistoryEntry[] {
    return [...this.data.history];
  }
  saveHistory(history: RecoveryHistoryEntry[]): void {
    this.data.history = [...history];
    this.persist();
  }
  getRetentionPolicy(): PhoenixRetentionPolicy {
    return { ...this.data.retentionPolicy };
  }
  saveRetentionPolicy(policy: PhoenixRetentionPolicy): void {
    this.data.retentionPolicy = { ...policy };
    this.persist();
  }
  pruneExpiredCases(nowMs = Date.now()): number {
    const beforeCases = this.data.cases.length;
    const caseCutoffMs = this.data.retentionPolicy.caseRetentionDays * 86_400_000;
    this.data.cases = this.data.cases.filter((c) => {
      if (c.expiresAt) {
        const exp = Date.parse(c.expiresAt);
        if (Number.isFinite(exp) && nowMs > exp) return false;
      }
      const updated = Date.parse(c.updatedAt);
      if (Number.isFinite(updated) && nowMs - updated > caseCutoffMs) return false;
      return true;
    });
    const histCutoffMs = this.data.retentionPolicy.historyRetentionDays * 86_400_000;
    this.data.history = this.data.history.filter((h) => {
      const ts = Date.parse(h.createdAt);
      return !Number.isFinite(ts) || nowMs - ts <= histCutoffMs;
    });
    this.data.retentionPolicy.lastPrunedAt = new Date(nowMs).toISOString();
    this.persist();
    return beforeCases - this.data.cases.length;
  }
}

