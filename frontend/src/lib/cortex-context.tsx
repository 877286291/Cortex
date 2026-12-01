"use client";

import type {CortexUser} from "./api";
import type {ChatThread} from "../data/chat";
import type {ReactNode} from "react";
import {authApi, workspaceApi} from "./api";
import {
  DEFAULT_MODEL_ID,
  loadThreadMetas,
  metaToChatThread,
  renameThreadMeta,
  removeThreadMeta,
  saveThreadMetas,
  setThreadPinned as setThreadPinnedMeta,
  upsertThreadMeta,
  type ThreadMeta,
} from "./threads";
import {createContext, useCallback, useContext, useEffect, useMemo, useState} from "react";

interface CortexContextValue {
  // auth
  user: CortexUser | null;
  authReady: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string, name: string) => Promise<void>;
  logout: () => Promise<void>;
  // threads
  threads: ChatThread[];
  /** Update a thread's title/preview + bump its position. */
  touchThread: (id: string, title: string, preview: string) => void;
  /** Rename a thread (sidebar meta only; position and time are preserved). */
  renameThread: (id: string, title: string) => void;
  /** Pin or unpin a thread (pinned threads float to the top of the list). */
  setThreadPinned: (id: string, pinned: boolean) => void;
  /** Delete one thread (sidebar meta + backend record). */
  deleteThread: (id: string) => void;
  /** Delete every thread (sidebar metas + backend records). */
  clearThreads: () => void;
}

const CortexContext = createContext<CortexContextValue | null>(null);

export function CortexProvider({children}: {children: ReactNode}) {
  const [user, setUser] = useState<CortexUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [metas, setMetas] = useState<ThreadMeta[]>([]);

  // Resolve the session once (the cortex_token cookie is same-origin via the proxy).
  useEffect(() => {
    let cancelled = false;
    authApi
      .me()
      .then(({user}) => {
        if (!cancelled) setUser(user);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAuthReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Read localStorage after mount to avoid an SSR/hydration mismatch.
  useEffect(() => {
    if (!authReady) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- external source (localStorage), post-hydration sync
    setMetas(loadThreadMetas());
  }, [authReady, user?.id]);

  const login = useCallback(async (username: string, password: string) => {
    const u = await authApi.login(username, password);
    setUser(u);
  }, []);

  const register = useCallback(async (username: string, password: string, name: string) => {
    const u = await authApi.register(username, password, name);
    setUser(u);
  }, []);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      /* the session is local anyway */
    }
    setUser(null);
  }, []);

  const touchThread = useCallback((id: string, title: string, preview: string) => {
    setMetas((current) => {
      const existing = current.find((m) => m.id === id);
      const meta: ThreadMeta = {
        id,
        title: title || existing?.title || "新对话",
        preview: preview || existing?.preview || title || "",
        updatedAt: Date.now(),
        modelId: existing?.modelId || DEFAULT_MODEL_ID,
        // New activity must not silently unpin a pinned thread.
        pinned: existing?.pinned,
        pinnedAt: existing?.pinnedAt,
      };
      const next = upsertThreadMeta(current, meta);
      saveThreadMetas(next);
      return next;
    });
  }, []);

  const renameThread = useCallback((id: string, title: string) => {
    setMetas((current) => {
      const next = renameThreadMeta(current, id, title);
      if (next === current) return current;
      saveThreadMetas(next);
      return next;
    });
  }, []);

  const setThreadPinned = useCallback((id: string, pinned: boolean) => {
    setMetas((current) => {
      const existing = current.find((m) => m.id === id);
      if (!existing || Boolean(existing.pinned) === pinned) return current;
      const next = setThreadPinnedMeta(current, id, pinned);
      saveThreadMetas(next);
      return next;
    });
  }, []);

  const deleteThread = useCallback((id: string) => {
    setMetas((current) => {
      const next = removeThreadMeta(current, id);
      saveThreadMetas(next);
      return next;
    });
    // Drop the backend's recorded turns too (best-effort — the sidebar is
    // local-first; a failed call only leaves orphaned history on the server).
    void workspaceApi.deleteThread(id).catch(() => undefined);
  }, []);

  const clearThreads = useCallback(() => {
    setMetas(() => {
      saveThreadMetas([]);
      return [];
    });
    void workspaceApi.clearThreads().catch(() => undefined);
  }, []);

  const threads = useMemo(
    () => metas.map((m) => metaToChatThread(m, user)),
    [metas, user],
  );

  const value = useMemo<CortexContextValue>(
    () => ({
      user,
      authReady,
      login,
      register,
      logout,
      threads,
      touchThread,
      renameThread,
      setThreadPinned,
      deleteThread,
      clearThreads,
    }),
    [user, authReady, login, register, logout, threads, touchThread, renameThread, setThreadPinned, deleteThread, clearThreads],
  );

  return <CortexContext.Provider value={value}>{children}</CortexContext.Provider>;
}

export function useCortex(): CortexContextValue {
  const ctx = useContext(CortexContext);
  if (!ctx) throw new Error("useCortex must be used within <CortexProvider>");
  return ctx;
}
