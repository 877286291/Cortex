"use client";

import {DEFAULT_AVATAR} from "../data/chat";
import type {CortexUser} from "./api";

/**
 * Thread metadata, persisted client-side (localStorage).
 *
 * The backend owns the conversation content (replayed via `agent/connect`);
 * the browser only keeps the sidebar metadata: id / title / preview / time.
 * Thread ids are client-generated and stable across sessions.
 */

const LEGACY_KEY = "cortex.threads.v1";
const MIGRATION_KEY = "cortex.threads.rebuild";
const storageKey = (userId: string) => `cortex.threads.v2.${userId}`;

export interface ThreadMeta {
  id: string;
  title: string;
  preview: string;
  updatedAt: number;
  modelId: string;
  /** Pinned threads float to the top of the sidebar list. */
  pinned?: boolean;
  /** When the thread was pinned — used to order the pinned group (newest first). */
  pinnedAt?: number;
}

export const DEFAULT_MODEL_ID = "cortex";

export function newThreadId(): string {
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function loadThreadMetas(userId: string): ThreadMeta[] {
  if (!userId || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ThreadMeta[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t) => t && typeof t.id === "string" && t.id.length > 0);
  } catch {
    return [];
  }
}

export function saveThreadMetas(userId: string, metas: ThreadMeta[]): void {
  if (!userId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(metas.slice(0, 200)));
  } catch {
    /* storage full / private mode — sidebar just won't persist */
  }
}

/** V1 mixed all accounts. Only the server knows which conversations are ours. */
export async function recoverThreadMetas(userId: string, signal: AbortSignal): Promise<ThreadMeta[] | null> {
  if (!userId || typeof window === "undefined") return null;
  try {
    const storage = window.localStorage;
    if (storage.getItem(LEGACY_KEY) !== null) {
      storage.removeItem(LEGACY_KEY);
      // Other users of the same browser will also need one rebuild each.
      storage.setItem(MIGRATION_KEY, "1");
    }
    if (!storage.getItem(MIGRATION_KEY) || storage.getItem(storageKey(userId)) !== null) return null;
    const response = await fetch("/workspace/me/threads", {signal, cache: "no-store"});
    if (!response.ok) return null;
    const data = await response.json();
    if (signal.aborted || data?.user !== userId || !Array.isArray(data.threads)) return null;
    return data.threads.map((entry: Omit<ThreadMeta, "modelId">) => ({...entry, modelId: DEFAULT_MODEL_ID}));
  } catch {
    // Offline or storage unavailable. Never fall back to the unowned cache.
    return null;
  }
}

/**
 * Pinned threads first (most recently pinned on top), the rest by updatedAt desc.
 * New activity on a pinned thread bumps its updatedAt but keeps it inside the
 * pinned group — it should not jump position just because a message arrived.
 */
export function sortThreadMetas(metas: ThreadMeta[]): ThreadMeta[] {
  return [...metas].sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0;
    const bPinned = b.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    if (aPinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
    return b.updatedAt - a.updatedAt;
  });
}

/** Insert or update a thread, keeping the list in sidebar order. */
export function upsertThreadMeta(metas: ThreadMeta[], meta: ThreadMeta): ThreadMeta[] {
  const next = metas.filter((m) => m.id !== meta.id).concat(meta);
  return sortThreadMetas(next).slice(0, 200);
}

export function removeThreadMeta(metas: ThreadMeta[], id: string): ThreadMeta[] {
  return metas.filter((m) => m.id !== id);
}

/** Change a thread's title only — position and updatedAt are left untouched. */
export function renameThreadMeta(metas: ThreadMeta[], id: string, title: string): ThreadMeta[] {
  const trimmed = title.trim();
  if (!trimmed) return metas;
  return metas.map((m) => (m.id === id && m.title !== trimmed ? {...m, title: trimmed} : m));
}

/** Pin or unpin a thread; re-sorts the list (pinned group by pinnedAt desc). */
export function setThreadPinned(metas: ThreadMeta[], id: string, pinned: boolean): ThreadMeta[] {
  const now = Date.now();
  const next = metas.map((m) =>
    m.id === id ? {...m, pinned, pinnedAt: pinned ? now : undefined} : m,
  );
  return sortThreadMetas(next);
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day === 1) return "昨天";
  if (day < 7) return `${day} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

/** Map a meta to the template's `ChatThread` shape (messages are loaded live). */
export function metaToChatThread(meta: ThreadMeta, user: CortexUser | null) {
  return {
    id: meta.id,
    title: meta.title,
    preview: meta.preview,
    updatedAt: relativeTime(meta.updatedAt),
    modelId: meta.modelId || DEFAULT_MODEL_ID,
    pinned: Boolean(meta.pinned),
    searchModeId: "quick-search",
    user: {
      avatar: DEFAULT_AVATAR,
      email: user?.id ?? "",
      name: user?.name ?? "访客",
    },
    messages: [],
  };
}
