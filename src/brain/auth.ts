import {
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AssistantConversation,
  AssistantMessage,
  AuthUserPublic,
  UserRole,
  UserUsageQuotaSnapshot,
} from './types.ts';

interface StoredUserRecord {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  saltHex: string;
  passwordHashHex: string;
  createdAt: string;
  lastLoginAt?: string;
}

interface TokenPayload {
  sub: string;
  email: string;
  role: UserRole;
  jti: string;
  exp: number;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, saltHex, 64).toString('hex');
}

function toPublicUser(u: StoredUserRecord): AuthUserPublic {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
  };
}

/**
 * Multi-user authentication & isolation service backed by scrypt password hashes
 * and HMAC-SHA256 signed revocable Bearer tokens.
 */
export class AuthService {
  private readonly filePath?: string;
  private readonly tokenSecret: Buffer;
  private readonly tokenTtlMs: number;
  private users: StoredUserRecord[];
  private readonly revokedTokens = new Set<string>();

  constructor(options?: { filePath?: string; tokenSecret?: string; tokenTtlHours?: number }) {
    this.filePath = options?.filePath ? path.resolve(options.filePath) : undefined;
    const rawSecret =
      options?.tokenSecret?.trim() ||
      process.env.GENESIS_AUTH_SECRET?.trim() ||
      randomBytes(32).toString('hex');
    this.tokenSecret = Buffer.from(rawSecret, 'utf-8');
    this.tokenTtlMs = Math.max(1, options?.tokenTtlHours ?? 24) * 3_600_000;
    this.users = this.filePath ? readJsonArray<StoredUserRecord>(this.filePath) : [];
  }

  private persist(): void {
    if (this.filePath) {
      writeJsonArray(this.filePath, this.users);
    }
  }

  userCount(): number {
    return this.users.length;
  }

  register(input: {
    email: string;
    password: string;
    displayName: string;
  }): { user: AuthUserPublic; token: string } {
    const email = input.email.trim().toLowerCase();
    const displayName = input.displayName.trim().slice(0, 80);
    const password = input.password;

    if (!EMAIL_REGEX.test(email) || email.length > 160) {
      throw new Error('Please provide a valid email address.');
    }
    if (!displayName || displayName.length < 2) {
      throw new Error('Display name must be at least 2 characters.');
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
      throw new Error('Password must be 8 to 200 characters.');
    }
    if (this.users.some((u) => u.email === email)) {
      throw new Error('An account with that email already exists.');
    }

    const saltHex = randomBytes(16).toString('hex');
    const passwordHashHex = hashPassword(password, saltHex);
    const nowIso = new Date().toISOString();
    // First registered user becomes workspace admin; subsequent public signups receive operator isolation role
    const role: UserRole = this.users.length === 0 ? 'admin' : 'operator';

    const record: StoredUserRecord = {
      id: `usr_${randomUUID().slice(0, 10)}`,
      email,
      displayName,
      role,
      saltHex,
      passwordHashHex,
      createdAt: nowIso,
      lastLoginAt: nowIso,
    };
    this.users.push(record);
    this.persist();

    const user = toPublicUser(record);
    const token = this.issueToken(record);
    return { user, token };
  }

  login(input: { email: string; password: string }): { user: AuthUserPublic; token: string } {
    const email = input.email.trim().toLowerCase();
    const record = this.users.find((u) => u.email === email);
    if (!record) {
      throw new Error('Invalid email or password.');
    }

    const computedHex = hashPassword(input.password, record.saltHex);
    const expectedBuf = Buffer.from(record.passwordHashHex, 'hex');
    const actualBuf = Buffer.from(computedHex, 'hex');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error('Invalid email or password.');
    }

    record.lastLoginAt = new Date().toISOString();
    this.persist();

    return {
      user: toPublicUser(record),
      token: this.issueToken(record),
    };
  }

  private issueToken(user: StoredUserRecord): string {
    const payload: TokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      jti: randomUUID(),
      exp: Date.now() + this.tokenTtlMs,
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
    const sig = createHmac('sha256', this.tokenSecret).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  verifyToken(token: string | undefined): AuthUserPublic | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.trim().split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    if (!body || !sig) return null;

    const expectedSig = createHmac('sha256', this.tokenSecret).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf-8');
    const expectedBuf = Buffer.from(expectedSig, 'utf-8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as TokenPayload;
      if (!payload.sub || !payload.jti || typeof payload.exp !== 'number') return null;
      if (Date.now() > payload.exp) return null;
      if (this.revokedTokens.has(payload.jti)) return null;
      const user = this.users.find((u) => u.id === payload.sub);
      return user ? toPublicUser(user) : null;
    } catch {
      return null;
    }
  }

  revokeToken(token: string | undefined): boolean {
    if (!token) return false;
    const parts = token.trim().split('.');
    if (parts.length !== 2) return false;
    try {
      const payload = JSON.parse(
        Buffer.from(parts[0], 'base64url').toString('utf-8')
      ) as TokenPayload;
      if (payload.jti) {
        this.revokedTokens.add(payload.jti);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  getUserById(userId: string): AuthUserPublic | null {
    const rec = this.users.find((u) => u.id === userId);
    return rec ? toPublicUser(rec) : null;
  }
}

/**
 * Server-enforced per-user rolling usage limiter (requests per minute and per 24h day).
 */
export class UserUsageQuotaTracker {
  private readonly minuteLimit: number;
  private readonly dailyLimit: number;
  private readonly hitsByUser = new Map<string, number[]>();

  constructor(options?: { minuteLimit?: number; dailyLimit?: number }) {
    this.minuteLimit = Math.max(1, options?.minuteLimit ?? 25);
    this.dailyLimit = Math.max(1, options?.dailyLimit ?? 400);
  }

  private pruneAndGet(userId: string, nowMs: number): number[] {
    const dayAgo = nowMs - 86_400_000;
    const list = (this.hitsByUser.get(userId) ?? []).filter((ts) => ts > dayAgo);
    this.hitsByUser.set(userId, list);
    return list;
  }

  getSnapshot(userId: string, nowMs = Date.now()): UserUsageQuotaSnapshot {
    const list = this.pruneAndGet(userId, nowMs);
    const minuteAgo = nowMs - 60_000;
    const minuteUsed = list.filter((ts) => ts > minuteAgo).length;
    const dailyUsed = list.length;
    const oldest = list[0];
    const resetAtMs = oldest ? oldest + 86_400_000 : nowMs + 86_400_000;
    return {
      userId,
      minuteLimit: this.minuteLimit,
      minuteUsed,
      dailyLimit: this.dailyLimit,
      dailyUsed,
      remainingToday: Math.max(0, this.dailyLimit - dailyUsed),
      resetAtIso: new Date(resetAtMs).toISOString(),
    };
  }

  consume(
    userId: string,
    nowMs = Date.now()
  ): { allowed: true; snapshot: UserUsageQuotaSnapshot } | { allowed: false; reason: string; snapshot: UserUsageQuotaSnapshot } {
    const list = this.pruneAndGet(userId, nowMs);
    const minuteAgo = nowMs - 60_000;
    const minuteUsed = list.filter((ts) => ts > minuteAgo).length;

    if (minuteUsed >= this.minuteLimit) {
      return {
        allowed: false,
        reason: `Per-minute usage limit (${this.minuteLimit} requests/min) reached. Please wait briefly.`,
        snapshot: this.getSnapshot(userId, nowMs),
      };
    }
    if (list.length >= this.dailyLimit) {
      return {
        allowed: false,
        reason: `Daily usage limit (${this.dailyLimit} requests/24h) reached for this account.`,
        snapshot: this.getSnapshot(userId, nowMs),
      };
    }

    list.push(nowMs);
    this.hitsByUser.set(userId, list);
    return {
      allowed: true,
      snapshot: this.getSnapshot(userId, nowMs),
    };
  }
}

/**
 * Strictly user-partitioned persistent conversation history store.
 */
export class UserConversationStore {
  private readonly filePath?: string;
  private conversations: AssistantConversation[];

  constructor(filePath?: string) {
    this.filePath = filePath ? path.resolve(filePath) : undefined;
    this.conversations = this.filePath
      ? readJsonArray<AssistantConversation>(this.filePath)
      : [];
  }

  private persist(): void {
    if (this.filePath) {
      writeJsonArray(this.filePath, this.conversations);
    }
  }

  listByUser(userId: string): AssistantConversation[] {
    return this.conversations
      .filter((c) => c.ownerUserId === userId)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  getForUser(conversationId: string, userId: string): AssistantConversation | null {
    const found = this.conversations.find((c) => c.id === conversationId);
    if (!found || found.ownerUserId !== userId) {
      return null;
    }
    return found;
  }

  createForUser(userId: string, title = 'New Conversation'): AssistantConversation {
    const nowIso = new Date().toISOString();
    const conv: AssistantConversation = {
      id: `conv_${randomUUID().slice(0, 10)}`,
      ownerUserId: userId,
      title: title.trim().slice(0, 80) || 'New Conversation',
      createdAt: nowIso,
      updatedAt: nowIso,
      messages: [],
    };
    this.conversations.unshift(conv);
    this.persist();
    return conv;
  }

  appendMessagesForUser(
    conversationId: string,
    userId: string,
    newMessages: AssistantMessage[],
    updatedTitle?: string
  ): AssistantConversation | null {
    const conv = this.conversations.find((c) => c.id === conversationId);
    if (!conv || conv.ownerUserId !== userId) {
      return null;
    }
    conv.messages.push(...newMessages);
    if (conv.messages.length > 80) {
      conv.messages = conv.messages.slice(-80);
    }
    if (updatedTitle && conv.title === 'New Conversation') {
      conv.title = updatedTitle.trim().slice(0, 80) || conv.title;
    }
    conv.updatedAt = new Date().toISOString();
    this.persist();
    return conv;
  }

  deleteForUser(conversationId: string, userId: string): boolean {
    const target = this.conversations.find((c) => c.id === conversationId);
    if (!target || target.ownerUserId !== userId) {
      return false;
    }
    this.conversations = this.conversations.filter((c) => c.id !== conversationId);
    this.persist();
    return true;
  }
}
