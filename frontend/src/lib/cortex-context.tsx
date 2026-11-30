"use client";

import type {CortexUser} from "./api";
import type {ChatThread} from "../data/chat";
import type {ReactNode} from "react";
import {authApi, workspaceApi} from "./api";
import {
  DEFAULT_MODEL_ID,
  loadThreadMetas,
  metaToChatThread,
  removeThreadMeta,
  saveThreadMetas,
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
      };
      const next = upsertThreadMeta(current, meta);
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
    () => ({user, authReady, login, register, logout, threads, touchThread, deleteThread, clearThreads}),
    [user, authReady, login, register, logout, threads, touchThread, deleteThread, clearThreads],
  );

  return <CortexContext.Provider value={value}>{children}</CortexContext.Provider>;
}

export function useCortex(): CortexContextValue {
  const ctx = useContext(CortexContext);
  if (!ctx) throw new Error("useCortex must be used within <CortexProvider>");
  return ctx;
}
