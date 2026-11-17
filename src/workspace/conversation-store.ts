import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';

/**
 * Per-user conversation history — a lightweight JSONL store backing the
 * `conversation_search` tool ("搜历史对话/回忆").
 *
 * Cortex has no persistent agent memory (the AG-UI frontend re-sends the full
 * history each run), so the only durable record of past conversations is this
 * store. The `ContextCompressingAgent` calls `recordConversation` after each
 * turn to append the user's message and the assistant's final answer.
 *
 * Storage: one file per user at
 *   <CORTEX_WORKSPACE_DIR | ~/.cortex/workspaces>/<userId>/conversations.jsonl
 * One JSON object per line: { t, threadId, role, text }. Appends are
 * fire-and-forget (never throw into the agent's main path) and each user file
 * is capped, so a long-lived user can't grow it without bound.
 */

const BASE =
  process.env.CORTEX_WORKSPACE_DIR ?? path.join(os.homedir(), '.cortex', 'workspaces');

const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2MB per user before rotation
const MAX_RECORDS = 4000; // safety cap on lines
const MAX_TEXT = 2000; // truncate recorded text so context stays cheap
const MAX_RESULT_BYTES = 1024 * 1024; // max bytes read during a search

export type Role = 'user' | 'assistant';

export interface ConversationEntry {
  t: number; // epoch ms
  threadId?: string;
  role: Role;
  text: string;
}

export interface SearchHit {
  threadId?: string;
  time: number;
  role: Role;
  text: string;
}

function userIdPath(userId: string): string {
  const s = (userId ?? '').trim().toLowerCase();
  if (!s || s.length > 32 || !/^[a-z0-9._-]+$/.test(s)) {
    throw new Error('invalid user id');
  }
  return path.join(BASE, s, 'conversations.jsonl');
}

function hash(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

/**
 * In-memory dedupe guard: the SAME user message can reach multiple agent steps
 * (and concurrent workers), so we record a given (user, message-hash) at most
 * once per ~10s window.
 */
const dedupe = new Map<string, number>();
function shouldRecord(userId: string, text: string): boolean {
  const key = `${userId}:${hash(text)}`;
  const now = Date.now();
  const last = dedupe.get(key);
  if (last && now - last < 10_000) return false;
  dedupe.set(key, now);
  if (dedupe.size > 2000) {
    for (const [k, v] of dedupe) if (now - v > 60_000) dedupe.delete(k);
  }
  return true;
}

function clamp(s: string): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t;
}

async function ensureFile(p: string): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, '', { flag: 'wx' }).catch(() => {});
}

/**
 * Append a user message + (optionally) the assistant reply to the history.
 * Never throws (callers await without try/catch in the main path).
 */
export async function recordConversation(
  userId: string,
  args: { threadId?: string; userText?: string; assistantText?: string },
): Promise<void> {
  const userText = clamp(args.userText ?? '');
  const assistantText = clamp(args.assistantText ?? '');
  if (!userText && !assistantText) return;
  const p = userIdPath(userId); // throws only on a malformed id
  const t = Date.now();
  const lines: string[] = [];
  if (userText && shouldRecord(userId, userText)) {
    lines.push(
      JSON.stringify({
        t,
        threadId: args.threadId ?? undefined,
        role: 'user',
        text: userText,
      } satisfies ConversationEntry),
    );
  }
  if (assistantText) {
    lines.push(
      JSON.stringify({
        t: t + 1,
        threadId: args.threadId ?? undefined,
        role: 'assistant',
        text: assistantText,
      } satisfies ConversationEntry),
    );
  }
  if (!lines.length) return;
  try {
    await ensureFile(p);
    let size = (await fs.stat(p).catch(() => null))?.size ?? 0;
    if (size + lines.join('\n').length > MAX_FILE_BYTES) {
      const old = (await fs.readFile(p, 'utf8')).split('\n').filter(Boolean);
      const keep = old.slice(-Math.floor(MAX_RECORDS / 2));
      await fs.writeFile(p, keep.join('\n') + '\n', 'utf8');
      size = keep.join('\n').length;
    }
    await fs.appendFile(p, lines.join('\n') + '\n', 'utf8');
  } catch {
    /* never surface history-recording failures into the agent's response */
  }
}

/**
 * Keyword search across a user's recorded history. Returns the most relevant
 * matches (case-insensitive substring, ranked by occurrence count) with role +
 * timestamp. Reads are bounded (most recent MAX_RESULT_BYTES).
 */
export async function searchConversation(
  userId: string,
  query: string,
  opts: { limit?: number; threads?: string[] } = {},
): Promise<{ query: string; count: number; truncated: boolean; hits: SearchHit[] }> {
  const p = userIdPath(userId);
  const q = query.trim().toLowerCase();
  if (!q) return { query, count: 0, truncated: false, hits: [] };
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
  const threadSet = opts.threads?.length ? new Set(opts.threads) : null;

  let raw = '';
  try {
    const st = await fs.stat(p);
    const take = Math.min(st.size, MAX_RESULT_BYTES);
    const start = st.size > take ? st.size - take : 0;
    const fh = await fs.open(p, 'r');
    const buf = Buffer.alloc(take);
    const { bytesRead } = await fh.read(buf, 0, take, start);
    raw = buf.subarray(0, bytesRead).toString('utf8');
    await fh.close();
  } catch {
    return { query, count: 0, truncated: false, hits: [] };
  }

  const lines = raw.split('\n').filter(Boolean);
  const scored: { hit: SearchHit; score: number }[] = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    let e: ConversationEntry;
    try {
      e = JSON.parse(lines[i]) as ConversationEntry;
    } catch {
      continue;
    }
    if (threadSet && e.threadId && !threadSet.has(e.threadId)) continue;
    const lower = e.text.toLowerCase();
    const occurrences = lower.split(q).length - 1;
    if (occurrences <= 0) continue;
    if (scored.length >= 200) {
      truncated = true;
      continue;
    }
    scored.push({
      hit: { threadId: e.threadId, time: e.t, role: e.role, text: e.text },
      score: occurrences,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.hit.time - a.hit.time);
  const hits = scored.slice(0, limit).map((s) => s.hit);
  return { query, count: hits.length, truncated, hits };
}
