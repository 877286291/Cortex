"use client";

import {usePathname} from "next/navigation";
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";

import {artifactPreview, FILE_RESTORED, type ArtifactRef} from "../../lib/artifacts";
import {WORKSPACE_TREE_CHANGED_EVENT, workspaceApi} from "../../lib/api";
import {projectAt} from "../../lib/projects";

import {
  collectDefaultExpanded,
  HOME_DIR_ID,
  mapCreateError,
  mapDeleteError,
  toWsNodes,
} from "./helpers";
import type {PreviewResult, WsCreateDraft, WsNode} from "./types";
import {LIVE_OUT_CAP, type TermEntry} from "./workspace-terminal";

/**
 * All workspace-panel state, owned by ChatShell (ABOVE AppLayout).
 *
 * AppLayout re-renders its aside through different branches when the viewport
 * crosses its responsive breakpoints (panel vs fixed aside vs mobile sheet),
 * which remounts the aside content and would drop any state held inside the
 * panel. Keeping the state one level up makes tabs/terminal/preview survive.
 */
export function useWorkspace() {
  const pathname = usePathname();
  // ChatShell remounts this hook when the workspace changes. Capture the
  // route here so pending batches and delayed folder reads keep their target.
  const scope = projectAt(pathname) ?? "me";
  const [tab, setTab] = useState("dirs");
  const [tree, setTree] = useState<WsNode[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /**
   * Expanded directory keys — the FileTree's controlled source of truth.
   * Lifted above the tree because the aside remounts on tab switches +
   * breakpoint changes; seeded from the server hint, then user-driven.
   */
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  /**
   * Selected row keys — the FileTree's controlled source of truth.
   * Set on left-click and right-click (so the context menu's target row is
   * highlighted); cleared when the active workspace changes.
   */
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  /** Pathname of the workspace whose expansion hint was applied. */
  const seededWs = useRef<string | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewRevision, setPreviewRevision] = useState<ArtifactRef>();
  /** Pathname of the chat whose file is open (paths are workspace-scoped). */
  const [previewChat, setPreviewChat] = useState<string | null>(null);
  /** Bumped on manual refresh so the open preview refetches. */
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const [termEntries, setTermEntries] = useState<TermEntry[]>([]);
  const [termRunning, setTermRunning] = useState(false);
  /** Mirror of `termRunning` for the same-tick guard in `runCommand`. */
  const termRunningRef = useRef(false);
  /** Right-click "new file / new folder" naming dialog (null = closed). */
  const [createDraft, setCreateDraft] = useState<WsCreateDraft | null>(null);
  const requestId = useRef(0);
  const termHistory = useRef<string[]>([]);
  const termHistIdx = useRef(-1);
  const termSeq = useRef(0);
  /** Serialized tree of the last successful load — change detection for the
   *  WORKSPACE_TREE_CHANGED_EVENT broadcast (listeners: the composer's @ menu). */
  const lastTreeJson = useRef("");
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!mounted.current) return;
    const id = ++requestId.current;
    try {
      const nodes = toWsNodes(await workspaceApi.tree(undefined, scope));
      if (!mounted.current || id !== requestId.current) return;
      setError(null);
      // Tell other views (the composer's @ menu) when the content actually
      // changed — polls that see no change stay silent.
      const json = JSON.stringify(nodes);
      if (json !== lastTreeJson.current) {
        lastTreeJson.current = json;
        window.dispatchEvent(new Event(WORKSPACE_TREE_CHANGED_EVENT));
        // Only write state when the content actually moved. `nodes` is a fresh
        // array on every 15s poll, so an unconditional setTree invalidated
        // every downstream useMemo AND made the panel re-bind its native
        // click / dblclick / contextmenu / keydown listeners each poll.
        setTree(nodes);
      }
      // First successful load of a workspace: seed expansion from the server
      // hint. Polls and manual refreshes keep the user's current expansion.
      if (seededWs.current !== pathname) {
        seededWs.current = pathname;
        // Include the synthetic home root: the server hint only covers real dirs.
        setExpandedKeys([HOME_DIR_ID, ...collectDefaultExpanded(nodes)]);
        // The selection belonged to the previous workspace.
        setSelectedKeys([]);
      }
    } catch (e) {
      if (!mounted.current || id !== requestId.current) return;
      if (!silent) setError(e instanceof Error ? e.message : "获取目录失败");
    }
  }, [pathname, scope]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
    if (previewPath) setPreviewNonce((n) => n + 1);
  }, [load, previewPath]);

  useEffect(() => {
    const refresh = () => void handleRefresh();
    window.addEventListener(FILE_RESTORED, refresh);
    return () => window.removeEventListener(FILE_RESTORED, refresh);
  }, [handleRefresh]);

  const closePreview = useCallback(() => {
    setPreviewPath(null);
    setPreviewRevision(undefined);
    setPreviewChat(null);
    setPreviewResult(null);
    // The preview tab disappears with the file; fall back if it was selected.
    setTab((t) => (t === "preview" ? "dirs" : t));
  }, []);

  // Fetch the open preview file (survives tab + aside remounts).
  useEffect(() => {
    if (!previewPath) return;
    let cancelled = false;
    const nonce = previewNonce;
    const request = previewRevision
      ? artifactPreview(previewPath, previewRevision)
      : workspaceApi.file(previewPath);
    request
      .then((data) => {
        if (!cancelled) setPreviewResult({path: previewPath, nonce, file: data, error: null});
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setPreviewResult({
            path: previewPath,
            nonce,
            file: null,
            error: e instanceof Error ? e.message : "读取文件失败",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [previewPath, previewNonce, previewRevision]);

  const openPreview = useCallback((path: string, chat: string, revision?: ArtifactRef) => {
    setPreviewPath(path);
    setPreviewRevision(revision);
    setPreviewNonce((n) => n + 1);
    setPreviewChat(chat);
    setTab("preview");
  }, []);

  const runCommand = useCallback(
    async (command: string) => {
      const cmd = command.trim();
      // Ref, not state: the input stays enabled while a command runs, so two
      // Enters in the same tick both saw termRunning === false and launched
      // two execs into the same persistent shell.
      if (!cmd || termRunningRef.current) return;
      if (termHistory.current[termHistory.current.length - 1] !== cmd) {
        termHistory.current = [...termHistory.current.slice(-49), cmd];
      }
      termHistIdx.current = -1;
      const id = ++termSeq.current;
      termRunningRef.current = true;
      setTermRunning(true);
      setTermEntries((prev) => [
        ...prev,
        {
          id,
          command: cmd,
          stdout: "",
          stderr: "",
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          pending: true,
          liveOut: "",
          liveErr: "",
        },
      ]);
      try {
        const res = await workspaceApi.exec(cmd, scope, (chunk) => {
          setTermEntries((prev) =>
            prev.map((en) =>
              en.id !== id
                ? en
                : {
                    ...en,
                    liveOut:
                      chunk.kind === "out" && en.liveOut.length < LIVE_OUT_CAP
                        ? en.liveOut + chunk.text
                        : en.liveOut,
                    liveErr:
                      chunk.kind === "err" && en.liveErr.length < LIVE_OUT_CAP
                        ? en.liveErr + chunk.text
                        : en.liveErr,
                  },
            ),
          );
        });
        setTermEntries((prev) =>
          prev.map((e) => (e.id === id ? {...e, ...res, pending: false} : e)),
        );
        void load(true); // files may have changed
      } catch (e) {
        const message = e instanceof Error ? e.message : "命令执行失败";
        setTermEntries((prev) =>
          prev.map((en) => (en.id === id ? {...en, error: message, pending: false} : en)),
        );
      } finally {
        termRunningRef.current = false;
        setTermRunning(false);
      }
    },
    [load, scope],
  );

  /** ArrowUp/Down command history; returns the input to show (null = no change). */
  const navTermHistory = useCallback((dir: -1 | 1): string | null => {
    const hist = termHistory.current;
    if (!hist.length) return null;
    if (dir === -1) {
      const idx = termHistIdx.current === -1 ? hist.length - 1 : Math.max(0, termHistIdx.current - 1);
      termHistIdx.current = idx;
      return hist[idx];
    }
    if (termHistIdx.current === -1) return null;
    const idx = termHistIdx.current + 1;
    if (idx >= hist.length) {
      termHistIdx.current = -1;
      return "";
    }
    termHistIdx.current = idx;
    return hist[idx];
  }, []);

  /** Open the naming dialog for a new file/folder under `parentKey`. */
  const startCreate = useCallback((kind: "file" | "dir", parentKey: string) => {
    setCreateDraft({
      kind,
      parentKey,
      name: kind === "file" ? "new-file.txt" : "new-folder",
      busy: false,
      error: null,
    });
  }, []);

  /** Confirm the naming dialog: create, expand the parent, refresh the tree. */
  const confirmCreate = useCallback(async () => {
    const draft = createDraft;
    if (!draft || draft.busy) return;
    const name = draft.name.trim();
    if (!name) {
      setCreateDraft((d) => (d ? {...d, error: "名称不能为空"} : d));
      return;
    }
    if (name === "." || name === ".." || /[/\\:]/.test(name)) {
      setCreateDraft((d) => (d ? {...d, error: "名称不合法（不能包含 / \\ 或 :）"} : d));
      return;
    }
    if (name.length > 128) {
      setCreateDraft((d) => (d ? {...d, error: "名称过长（最多 128 个字符）"} : d));
      return;
    }
    const parent = draft.parentKey === HOME_DIR_ID ? "" : draft.parentKey;
    const rel = parent ? `${parent}/${name}` : name;
    setCreateDraft((d) => (d ? {...d, busy: true, error: null} : d));
    try {
      if (draft.kind === "file") {
        await workspaceApi.createFile(rel, scope);
      } else {
        await workspaceApi.createDir(rel, scope);
      }
      // Make sure the new entry is visible.
      setExpandedKeys((prev) =>
        prev.includes(draft.parentKey) ? prev : [...prev, draft.parentKey],
      );
      setCreateDraft(null);
      await load(true);
    } catch (e) {
      setCreateDraft((d) =>
        d
          ? {...d, busy: false, error: mapCreateError(e instanceof Error ? e.message : "创建失败")}
          : d,
      );
    }
  }, [createDraft, load, setExpandedKeys, scope]);

  /** Pending delete confirmation (null = closed); a batch of one is a plain delete. */
  const [pendingDelete, setPendingDelete] = useState<{path: string; isDir: boolean}[] | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const requestDelete = useCallback((items: {path: string; isDir: boolean}[]) => {
    if (!items.length) return;
    setDeleteError(null);
    setPendingDelete(items);
  }, []);

  /**
   * Confirm delete. Deletes each target in turn (the API is single-path).
   * Closes the dialog when every target succeeds; when some fail, keeps it
   * open with the failed subset so a retry redoes exactly those. The danger
   * button must not use slot="close" (it would dismiss on failure).
   */
  const confirmDelete = useCallback(async () => {
    const items = pendingDelete;
    if (!items?.length || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const deleted: string[] = [];
    const errors: string[] = [];
    for (const {path} of items) {
      try {
        await workspaceApi.deleteFile(path, scope);
        deleted.push(path);
      } catch (e) {
        errors.push(mapDeleteError(e instanceof Error ? e.message : "删除失败"));
      }
    }
    setDeleteBusy(false);
    if (!deleted.length) {
      setDeleteError([...new Set(errors)].join("；"));
      return;
    }
    if (
      previewPath != null &&
      deleted.some((p) => previewPath === p || previewPath.startsWith(p + "/"))
    ) {
      closePreview();
    }
    // Any selection on a deleted node (or inside it) is now dangling.
    setSelectedKeys((prev) =>
      prev.filter((k) => !deleted.some((p) => k === p || k.startsWith(p + "/"))),
    );
    await load(true);
    if (errors.length) {
      setPendingDelete(items.filter((it) => !deleted.includes(it.path)));
      setDeleteError([...new Set(errors)].join("；"));
    } else {
      setPendingDelete(null);
    }
  }, [pendingDelete, deleteBusy, load, previewPath, closePreview, scope]);

  // ── Upload (files / whole folder) into a workspace directory ──
  /** True while an upload request is in flight. */
  const [uploading, setUploading] = useState(false);
  /**
   * Transient upload-FAILURE banner (null = hidden). The in-flight state is
   * not a banner — it shows as spinners on the header upload buttons.
   */
  const [uploadNotice, setUploadNotice] = useState<{text: string} | null>(null);
  const uploadNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (uploadNoticeTimer.current) clearTimeout(uploadNoticeTimer.current);
    },
    [],
  );

  /**
   * Upload browser files into a workspace directory ("" = root). Folder
   * uploads keep their structure via webkitRelativePath. Expands the
   * destination and refreshes the tree on success.
   */
  const uploadFilesTo = useCallback(
    async (destDir: string, items: {file: File; relPath: string}[]) => {
      if (!items.length || uploading) return;
      setUploading(true);
      setUploadNotice(null);
      const flashError = (text: string) => {
        setUploadNotice({text});
        if (uploadNoticeTimer.current) clearTimeout(uploadNoticeTimer.current);
        uploadNoticeTimer.current = setTimeout(() => setUploadNotice(null), 5000);
      };
      try {
        await workspaceApi.uploadFiles(items, destDir, scope);
        const targetKey = destDir || HOME_DIR_ID;
        setExpandedKeys((prev) => (prev.includes(targetKey) ? prev : [...prev, targetKey]));
        await load(true);
        // No success banner: the refreshed tree showing the new file is the
        // feedback (per user request). Failures still surface in red.
      } catch (e) {
        flashError(e instanceof Error ? e.message : "上传失败");
      } finally {
        setUploading(false);
      }
    },
    [uploading, load, setExpandedKeys, scope],
  );

  return {
    scope,
    tab,
    setTab,
    tree,
    error,
    refreshing,
    uploading,
    uploadNotice,
    uploadFilesTo,
    expandedKeys,
    setExpandedKeys,
    selectedKeys,
    setSelectedKeys,
    load,
    handleRefresh,
    previewPath,
    previewChat,
    previewNonce,
    previewResult,
    openPreview,
    closePreview,
    termEntries,
    termRunning,
    runCommand,
    navTermHistory,
    createDraft,
    setCreateDraft,
    startCreate,
    confirmCreate,
    pendingDelete,
    setPendingDelete,
    requestDelete,
    deleteBusy,
    deleteError,
    confirmDelete,
  };
}

export type WorkspaceState = ReturnType<typeof useWorkspace>;
