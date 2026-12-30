"use client";

import type {CortexUser} from "./api";
import type {ChatThread} from "../data/chat";
import type {ReactNode} from "react";
import {threadProject} from "./projects";
import {authApi, workspaceApi} from "./api";
import {
  DEFAULT_MODEL_ID,
  loadThreadMetas,
  metaToChatThread,
  recoverThreadMetas,
  renameThreadMeta,
  removeThreadMeta,
  saveThreadMetas,
  setThreadPinned as setThreadPinnedMeta,
  sortThreadMetas,
  upsertThreadMeta,
  type ThreadMeta,
} from "./threads";
import {clearPendingChats} from "./pending-chat";
import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from "react";

interface CortexContextValue {
  // auth
  user: CortexUser | null;
  authReady: boolean;
  authUnavailable: boolean;
  retryAuth: () => void;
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

function sessionFor(user: CortexUser | null) {
  return {user, metas: user ? loadThreadMetas(user.id) : [], modified: false};
}

const signedOut = sessionFor(null);

export function CortexProvider({children, hasSessionCookie}: {
  children: ReactNode;
  hasSessionCookie: boolean;
}) {
  // Switch account and metadata together. No render can pair a new user
  // with the preceding user's sidebar, even before effects run.
  const [session, setSession] = useState<ReturnType<typeof sessionFor> | undefined>(
    hasSessionCookie ? undefined : signedOut,
  );
  const {user, metas, modified} = session ?? signedOut;
  const authReady = session !== undefined;
  const [probeFailed, setProbeFailed] = useState(false);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const retryAuth = useCallback(() => {
    setProbeFailed(false);
    setProbeAttempt((n) => n + 1);
  }, []);
  const recovery = useRef<AbortController | null>(null);
  const changeUser = useCallback((next: CortexUser | null) => {
    recovery.current?.abort();
    clearPendingChats();
    setSession(sessionFor(next));
  }, []);

  // An absent cookie means signed out. Only the backend can validate a present one.
  useEffect(() => {
    if (!hasSessionCookie) return;
    const controller = new AbortController();
    void authApi.me(controller.signal).then(({user}) => {
      if (controller.signal.aborted) return;
      // Login may already have completed while the initial probe was slow.
      const initial = sessionFor(user);
      setSession((current) => current ?? initial);
    }).catch(() => {
      if (!controller.signal.aborted) setProbeFailed(true);
    });
    return () => controller.abort();
  }, [hasSessionCookie, probeAttempt]);

  const updateMetas = useCallback((update: (current: ThreadMeta[]) => ThreadMeta[]) => {
    setSession((session) => {
      // A stale stream or restore callback may still hold a previous session.
      if (!user || user !== session?.user) return session;
      const next = update(session.metas);
      return next === session.metas ? session : {...session, metas: next, modified: true};
    });
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    recovery.current = controller;
    void recoverThreadMetas(user.id, controller.signal).then((restored) => {
      if (!restored || controller.signal.aborted) return;
      updateMetas((current) => {
        const existing = new Set(current.map((m) => m.id));
        return sortThreadMetas([...current, ...restored.filter((m) => !existing.has(m.id))]).slice(0, 200);
      });
    });
    return () => controller.abort();
  }, [user, updateMetas]);

  useEffect(() => {
    if (user && modified) saveThreadMetas(user.id, metas);
  }, [user, metas, modified]);

  const login = useCallback(async (username: string, password: string) => {
    const u = await authApi.login(username, password);
    changeUser(u);
  }, [changeUser]);

  const register = useCallback(async (username: string, password: string, name: string) => {
    const u = await authApi.register(username, password, name);
    changeUser(u);
  }, [changeUser]);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      /* the session is local anyway */
    }
    changeUser(null);
  }, [changeUser]);

  const touchThread = useCallback((id: string, title: string, preview: string) => {
    if (threadProject(id)) return; // Project conversations are listed by the server.
    updateMetas((current) => {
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
      return upsertThreadMeta(current, meta);
    });
  }, [updateMetas]);

  const renameThread = useCallback((id: string, title: string) => {
    updateMetas((current) => renameThreadMeta(current, id, title));
  }, [updateMetas]);

  const setThreadPinned = useCallback((id: string, pinned: boolean) => {
    updateMetas((current) => {
      const existing = current.find((m) => m.id === id);
      if (!existing || Boolean(existing.pinned) === pinned) return current;
      return setThreadPinnedMeta(current, id, pinned);
    });
  }, [updateMetas]);

  const deleteThread = useCallback((id: string) => {
    updateMetas((current) => removeThreadMeta(current, id));
    // Drop the backend's recorded turns too (best-effort — the sidebar is
    // local-first; a failed call only leaves orphaned history on the server).
    void workspaceApi.deleteThread(id).catch(() => undefined);
  }, [updateMetas]);

  const clearThreads = useCallback(() => {
    recovery.current?.abort();
    updateMetas(() => []);
    void workspaceApi.clearThreads().catch(() => undefined);
  }, [updateMetas]);

  const threads = useMemo(
    () => metas.map((m) => metaToChatThread(m, user)),
    [metas, user],
  );

  const value = useMemo<CortexContextValue>(
    () => ({
      user,
      authReady,
      authUnavailable: !authReady && probeFailed,
      retryAuth,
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
    [user, authReady, probeFailed, retryAuth, login, register, logout, threads, touchThread, renameThread, setThreadPinned, deleteThread, clearThreads],
  );

  return <CortexContext.Provider value={value}>{children}</CortexContext.Provider>;
}

export function useCortex(): CortexContextValue {
  const ctx = useContext(CortexContext);
  if (!ctx) throw new Error("useCortex must be used within <CortexProvider>");
  return ctx;
}
