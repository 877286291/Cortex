import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { MASTRA_RESOURCE_ID_KEY, type RequestContext } from '@mastra/core/request-context';
import { CORTEX_USER_ID_KEY } from '../workspace/workspace';

/**
 * Built-in user & session system.
 *
 * - Storage: SQLite (node:sqlite, no external deps) at
 *   `CORTEX_AUTH_DB` (default ~/.cortex/auth.db).
 * - Passwords: scrypt hash with a per-user salt.
 * - Sessions: 32 random-byte tokens, 7-day TTL. Only the SHA-256 hash of the
 *   token is stored, so a DB leak does not expose live session tokens.
 * - Identity travels to the client as a `cortex_token` cookie (set by the auth
 *   routes, read by the CopilotKit runtime via the browser on same-origin
 *   requests). Direct HTTP routes (workspace upload/list) also accept an
 *   `x-user-id` header for simple/scripted clients.
 */

const DB_PATH = process.env.CORTEX_AUTH_DB ?? path.join(os.homedir(), '.cortex', 'auth.db');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const COOKIE_NAME = 'cortex_token';
export const AUTH_COOKIE_NAME = COOKIE_NAME;

export class AuthError extends Error {
  constructor(message: string, public status: number = 400) {
    super(message);
    this.name = 'AuthError';
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function hashPassword(password: string, salt: Buffer): string {
  return scryptSync(password, salt, 32).toString('hex');
}

let db: DatabaseSync | null = null;
function getDb(): DatabaseSync {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      pass_hash  TEXT NOT NULL,
      salt       TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  return db;
}

export interface PublicUser {
  id: string;
  name: string;
  createdAt: string;
}

function toPublic(row: { id: string; name: string; created_at: string }): PublicUser {
  return { id: row.id, name: row.name, createdAt: row.created_at };
}

export interface RegisterInput {
  username?: string;
  password?: string;
  name?: string;
}

/** Validate the user-id charset (same rules as the workspace container). */
export function assertValidUsername(username: string): void {
  const s = (username ?? '').trim();
  if (s.length < 2 || s.length > 32 || !/^[a-z0-9._-]+$/i.test(s)) {
    throw new AuthError('用户名需为 2-32 位字母/数字（可含 . _ -）');
  }
  throwIfNever(s);
}

// 防止用户名里出现保留字
function throwIfNever(s: string): void {
  if (['admin', 'root', 'system'].includes(s.toLowerCase())) {
    throw new AuthError('该用户名不可用');
  }
}

function assertValidPassword(password: string): void {
  if (typeof password !== 'string' || password.length < 6 || password.length > 100) {
    throw new AuthError('密码需为 6-100 位');
  }
}

/** 注册：返回新会话 token（明文，仅这一次；库里只存 hash）。 */
export function registerUser(input: RegisterInput): { user: PublicUser; token: string } {
  const username = (input.username ?? '').trim();
  const password = input.password ?? '';
  const name = (input.name ?? '').trim().slice(0, 40) || username;
  assertValidUsername(username);
  assertValidPassword(password);

  const key = username.toLowerCase();
  const d = getDb();
  const existing = d.prepare('SELECT id FROM users WHERE lower(id) = ?').get(key) as { id: string } | undefined;
  if (existing) throw new AuthError('该用户名已被注册', 409);

  const salt = randomBytes(16).toString('hex');
  const passHash = hashPassword(password, Buffer.from(salt, 'hex'));
  d.prepare('INSERT INTO users (id, name, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)').run(
    key,
    name,
    passHash,
    salt,
    new Date().toISOString(),
  );

  const token = randomBytes(32).toString('hex');
  insertSession(d, key, token);
  const row = d.prepare('SELECT id, name, created_at FROM users WHERE id = ?').get(key) as
    | { id: string; name: string; created_at: string }
    | undefined;
  return { user: toPublic(row!), token };
}

/** 登录：校验密码，成功返回会话 token。 */
export function loginUser(input: { username?: string; password?: string }): {
  user: PublicUser;
  token: string;
} {
  const username = (input.username ?? '').trim().toLowerCase();
  const password = input.password ?? '';
  const d = getDb();
  const row = d.prepare('SELECT id, name, pass_hash, salt, created_at FROM users WHERE lower(id) = ?').get(
    username,
  ) as { id: string; name: string; pass_hash: string; salt: string; created_at: string } | undefined;
  // 固定一次 scrypt 计算，减少"用户不存在"与"密码错误"的时序差异
  const salt = row?.salt ?? '00'.repeat(16);
  const hash = hashPassword(password, Buffer.from(salt, 'hex'));
  if (!row) throw new AuthError('用户名或密码错误', 401);
  const ok =
    row.salt === salt &&
    timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(row.pass_hash, 'hex'));
  if (!ok) throw new AuthError('用户名或密码错误', 401);

  const token = randomBytes(32).toString('hex');
  insertSession(d, row.id, token);
  return { user: toPublic(row), token };
}

function insertSession(d: DatabaseSync, userId: string, token: string): void {
  const now = Date.now();
  d.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    hashToken(token),
    userId,
    new Date().toISOString(),
    now + SESSION_TTL_MS,
  );
  // 清理过期会话
  d.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
}

/** 用 token 解析当前用户；无有效会话返回 undefined。 */
export function userFromToken(token: string | null | undefined): PublicUser | undefined {
  if (!token) return undefined;
  const d = getDb();
  const row = d
    .prepare(
      `SELECT u.id, u.name, u.created_at FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(hashToken(token), Date.now()) as { id: string; name: string; created_at: string } | undefined;
  return row ? toPublic(row) : undefined;
}

/** 登出：删除该会话。 */
export function logoutUser(token: string | null | undefined): boolean {
  if (!token) return false;
  const d = getDb();
  const res = d.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  return res.changes > 0;
}

/* ── 请求身份解析（CopilotKit setContext + workspace 路由共用） ───────────── */

export interface Identity {
  userId: string;
  name: string;
  /** 来自真实登录会话（true）还是演示占位（false） */
  authenticated: boolean;
}

export const DEFAULT_IDENTITY: Identity = {
  userId: 'demo',
  name: 'Aurora',
  authenticated: false,
};

function cookieValue(req: { cookies?: { get: (k: string) => string | undefined } }, name: string): string | undefined {
  try {
    const v = req.cookies?.get?.(name);
    if (typeof v === 'string') return v;
    // 兜底：手工解析（Hono 的 c.req.header('cookie')）
    const raw = (req as { header?: (k: string) => string | undefined }).header?.('cookie');
    if (!raw) return undefined;
    const m = raw.split(';').map((p) => p.trim()).find((p) => p.startsWith(name + '='));
    return m ? decodeURIComponent(m.slice(name.length + 1)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the acting user for a request:
 *   1. `cortex_token` cookie → authenticated session
 *   2. `x-user-id` header   → trusted simple client (scripts/dev)
 *   3. demo identity        → unauthenticated fallback
 */
export function resolveIdentity(req: {
  cookies?: { get: (k: string) => string | undefined };
  header?: (k: string) => string | undefined;
}): Identity {
  const token = cookieValue(req, COOKIE_NAME);
  const user = token ? userFromToken(token) : undefined;
  if (user) return { userId: user.id, name: user.name, authenticated: true };
  const header = req.header?.('x-user-id')?.trim();
  if (header) {
    try {
      const key = header.toLowerCase().replace(/[^a-z0-9._-]/g, '');
      if (key.length >= 2) return { userId: key, name: key, authenticated: false };
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_IDENTITY;
}

/**
 * CopilotKit route hook: stamp the acting user (id + name) and the per-user
 * memory resourceId into the request context, so tools and memory are scoped
 * to the right user.
 */
export function setAuthContext(
  c: { req: { cookies?: { get: (k: string) => string | undefined }; header?: (k: string) => string | undefined } },
  requestContext: RequestContext,
): void {
  const identity = resolveIdentity(c.req);
  requestContext.set(CORTEX_USER_ID_KEY, identity.userId);
  requestContext.set('cortexUserName', identity.name);
  requestContext.set(MASTRA_RESOURCE_ID_KEY, `cortex:${identity.userId}`);
}
