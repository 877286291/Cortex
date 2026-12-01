"use client";

import {
  ArrowDownToLine,
  ArrowRotateRight,
  ChevronsCollapseUpRight,
  ChevronsExpandUpRight,
  Copy,
  Eye,
  FileArrowDown,
  FileCode,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  House,
  Terminal,
  TrashBin,
} from "@gravity-ui/icons";
import {AlertDialog, Button, Input, Label, Modal, Tabs, Tooltip} from "@heroui/react";
import {ContextMenu, FileTree, useAppLayout} from "@heroui-pro/react";
import {Markdown} from "@heroui-pro/react/markdown";
import {usePathname} from "next/navigation";
import {Collection} from "react-aria-components/Collection";
import {DropIndicator, useDragAndDrop} from "react-aria-components";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import type {Key} from "react";

import {workspaceApi} from "../lib/api";
import type {WorkspaceFilePreview, WorkspaceTreeNode} from "../lib/api";

/** Auto-refresh cadence while the panel is open (agent writes files mid-run). */
const POLL_INTERVAL_MS = 15_000;

/**
 * Synthetic root row: the workspace's home directory. Real node ids are
 * workspace-relative paths (never starting with "/"), so this id cannot
 * collide with an actual file or folder.
 */
const HOME_DIR_ID = "/home";

/** Workspace tree node extended with a stable key (its relative path). */
interface WsNode {
  id: string;
  name: string;
  type: "dir" | "file";
  size?: number;
  expanded?: boolean;
  children?: WsNode[];
}

/**
 * Right-click "new file / new folder" dialog draft, lifted into useWorkspace
 * so the typed name survives aside remounts (see the useWorkspace note).
 */
export interface WsCreateDraft {
  kind: "file" | "dir";
  /** Node the new item goes under; HOME_DIR_ID means the workspace root. */
  parentKey: string;
  name: string;
  busy: boolean;
  error: string | null;
}

/** Parent key of a node id; top-level entries resolve to the synthetic home root. */
function parentKeyOf(id: string): string {
  const idx = id.lastIndexOf("/");
  return idx > 0 ? id.slice(0, idx) : HOME_DIR_ID;
}

/** Translate the backend's English error strings for the create endpoints. */
function mapCreateError(message: string): string {
  if (/already exists/i.test(message)) return "同名文件或文件夹已存在";
  if (/invalid/i.test(message)) return "名称不合法（不能包含 / \\ 或 :）";
  if (/escape/i.test(message)) return "无效的路径";
  return message;
}

/** Translate the backend's English error strings for the move endpoint. */
function mapMoveError(message: string): string {
  if (/target already exists/i.test(message)) return "目标位置已存在同名项";
  if (/target parent not found/i.test(message)) return "目标目录不存在";
  if (/own subtree/i.test(message)) return "不能移动到自身的子目录";
  if (/not found/i.test(message)) return "文件或文件夹已不存在";
  if (/workspace root/i.test(message)) return "不能移动工作区根目录";
  return message;
}

function toWsNodes(nodes: WorkspaceTreeNode[], parent = ""): WsNode[] {
  return nodes.map((node) => {
    const id = parent ? `${parent}/${node.name}` : node.name;
    return {
      id,
      name: node.name,
      type: node.type,
      size: node.size,
      expanded: node.expanded,
      children: node.children?.length ? toWsNodes(node.children, id) : undefined,
    };
  });
}

/** Directories the server asked to start expanded (upper levels). */
function collectDefaultExpanded(nodes: WsNode[]): string[] {
  const out: string[] = [];
  const walk = (list: WsNode[]) => {
    for (const node of list) {
      if (node.type !== "dir" || !node.children?.length) continue;
      if (node.expanded) out.push(node.id);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function formatBytes(size?: number): string {
  if (size == null) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdown(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

function isImageFile(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(name);
}

function isPdfFile(name: string): boolean {
  return /\.pdf$/i.test(name);
}

function isOfficeFile(name: string): boolean {
  return /\.(docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(name);
}

/** Binary previews above these sizes would strain the browser tab. */
const IMAGE_PREVIEW_MAX = 20 * 1024 * 1024;
const PDF_PREVIEW_MAX = 100 * 1024 * 1024;
const OFFICE_PREVIEW_MAX = 50 * 1024 * 1024;

function isCodeFile(name: string): boolean {
  return /\.(py|js|jsx|ts|tsx|json|ya?ml|sh|css|html?|sql|toml|ini|cfg|env|txt)$/i.test(name);
}

function FileIcon({name}: {name: string}) {
  return isCodeFile(name) ? (
    <FileCode className="text-muted size-4" />
  ) : (
    <FileText className="text-muted size-4" />
  );
}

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
  /** Pathname of the chat whose file is open (paths are workspace-scoped). */
  const [previewChat, setPreviewChat] = useState<string | null>(null);
  /** Bumped on manual refresh so the open preview refetches. */
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const [termEntries, setTermEntries] = useState<TermEntry[]>([]);
  const [termRunning, setTermRunning] = useState(false);
  /** Right-click "new file / new folder" naming dialog (null = closed). */
  const [createDraft, setCreateDraft] = useState<WsCreateDraft | null>(null);
  const requestId = useRef(0);
  const termHistory = useRef<string[]>([]);
  const termHistIdx = useRef(-1);
  const termSeq = useRef(0);

  const load = useCallback(async (silent = false) => {
    const id = ++requestId.current;
    try {
      const nodes = toWsNodes(await workspaceApi.tree());
      if (id !== requestId.current) return;
      setTree(nodes);
      setError(null);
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
      if (id !== requestId.current) return;
      if (!silent) setError(e instanceof Error ? e.message : "获取目录失败");
    }
  }, [pathname]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
    if (previewPath) setPreviewNonce((n) => n + 1);
  }, [load, previewPath]);

  const closePreview = useCallback(() => {
    setPreviewPath(null);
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
    workspaceApi
      .file(previewPath)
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
  }, [previewPath, previewNonce]);

  const openPreview = useCallback((path: string, chat: string) => {
    setPreviewPath(path);
    setPreviewChat(chat);
    setTab("preview");
  }, []);

  const runCommand = useCallback(
    async (command: string) => {
      const cmd = command.trim();
      if (!cmd || termRunning) return;
      if (termHistory.current[termHistory.current.length - 1] !== cmd) {
        termHistory.current = [...termHistory.current.slice(-49), cmd];
      }
      termHistIdx.current = -1;
      const id = ++termSeq.current;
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
        },
      ]);
      try {
        const res = await workspaceApi.exec(cmd);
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
        setTermRunning(false);
      }
    },
    [load, termRunning],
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
        await workspaceApi.createFile(rel);
      } else {
        await workspaceApi.createDir(rel);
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
  }, [createDraft, load, setExpandedKeys]);

  /** Pending delete confirmation (null = closed). */
  const [pendingDelete, setPendingDelete] = useState<{path: string; isDir: boolean} | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const requestDelete = useCallback((path: string, isDir: boolean) => {
    setDeleteError(null);
    setPendingDelete({path, isDir});
  }, []);

  /**
   * Confirm delete. Closes the dialog on success; keeps it open with an
   * inline error on failure (so the danger button must not use slot="close").
   */
  const confirmDelete = useCallback(async () => {
    const target = pendingDelete;
    if (!target || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await workspaceApi.deleteFile(target.path);
      if (
        previewPath != null &&
        (previewPath === target.path || previewPath.startsWith(target.path + "/"))
      ) {
        closePreview();
      }
      // A selection on the deleted node (or inside it) is now dangling.
      setSelectedKeys((prev) =>
        prev.length > 0 && (prev[0] === target.path || prev[0].startsWith(target.path + "/"))
          ? []
          : prev,
      );
      setPendingDelete(null);
      await load(true);
    } catch (e) {
      const message = e instanceof Error ? e.message : "删除失败";
      setDeleteError(/not found/i.test(message) ? "文件或文件夹已不存在" : message);
    } finally {
      setDeleteBusy(false);
    }
  }, [pendingDelete, deleteBusy, load, previewPath, closePreview]);

  return {
    tab,
    setTab,
    tree,
    error,
    refreshing,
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

/**
 * Right-hand workspace panel, split into tabs:
 * 目录 (directory tree) · 终端 (one-shot shell) · 预览 (file preview,
 * fullscreen-able). The agent's TODO checklist is no longer a tab here —
 * it renders as a card inside the conversation (see TodoCard).
 */
export function WorkspaceTreePanel({ws}: {ws: WorkspaceState}) {
  const pathname = usePathname();
  const isAsideOpen = useAppLayout()?.isAsideOpen ?? true;
  // Destructure stable (useCallback) refs so effect deps don't track the
  // whole ws object (recreated every render).
  const {
    load,
    openPreview,
    closePreview,
    previewPath,
    previewChat,
    setExpandedKeys,
    setSelectedKeys,
  } = ws;

  // Initial load + reload when the active chat (workspace) changes.
  // Expansion re-seeding for the new workspace happens inside load().
  useEffect(() => {
    void load();
  }, [load, pathname]);

  // Drop a preview opened in a different chat (paths are workspace-scoped).
  // Runs on remounts too, but is a no-op while the chat is unchanged.
  useEffect(() => {
    if (previewPath != null && previewChat != null && previewChat !== pathname) {
      closePreview();
    }
  }, [closePreview, previewChat, previewPath, pathname]);

  // Light polling while the panel is visible so agent-generated files appear.
  useEffect(() => {
    if (!isAsideOpen) return;
    const id = setInterval(() => void load(true), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [isAsideOpen, load]);

  const byId = useMemo(() => {
    const map = new Map<string, WsNode>();
    const walk = (list: WsNode[]) => {
      for (const node of list) {
        map.set(node.id, node);
        if (node.children) walk(node.children);
      }
    };
    if (ws.tree) walk(ws.tree);
    return map;
  }, [ws.tree]);

  // Wrap the workspace contents in a synthetic 家目录 root so the tree
  // shows the full hierarchy (家目录 → top-level entries), like an OS
  // file explorer.
  const treeItems = useMemo<WsNode[]>(
    () =>
      ws.tree
        ? [{id: HOME_DIR_ID, name: "家目录", type: "dir", children: ws.tree}]
        : [],
    [ws.tree],
  );

  // Files open in the 预览 tab; folders just expand/collapse in place.
  // Selection is controlled (see FileTree selectedKeys) so it persists and
  // can be driven by right-clicks as well.
  const handleSelectionChange = useCallback(
    (keys: Key | Set<Key>) => {
      const key = keys instanceof Set ? keys.values().next().value : keys;
      setSelectedKeys(key && key !== "none" ? [String(key)] : []);
      if (!key || key === "none") return;
      const node = byId.get(String(key));
      if (node?.type === "file") openPreview(node.id, pathname ?? "/new");
    },
    [byId, openPreview, pathname, setSelectedKeys],
  );

  // Clicking a directory row (anywhere except the chevron, which toggles on
  // its own) expands/collapses it, like an OS file explorer. Right-clicking
  // opens our own context menu (TreeContextMenu). Both are bound as native
  // listeners (not React onClick) so they work even when React's delegated
  // event dispatch is unavailable for this subtree.
  const treeWrapRef = useRef<HTMLDivElement>(null);
  /** Open context menu: right-clicked node id (null = blank area) + cursor point. */
  const [menu, setMenu] = useState<{key: string | null; x: number; y: number} | null>(null);
  useEffect(() => {
    const el = treeWrapRef.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest(".file-tree__chevron, button")) return;
      const key = target.closest<HTMLElement>(".file-tree__item")?.dataset.key;
      if (!key) return;
      if (key !== HOME_DIR_ID && byId.get(key)?.type !== "dir") return;
      setExpandedKeys((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
      );
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const key =
        (e.target as Element).closest<HTMLElement>(".file-tree__item")?.dataset.key ?? null;
      // Highlight the right-clicked row so the menu's target is obvious
      // (blank area → no selection).
      setSelectedKeys(key ? [key] : []);
      setMenu({key, x: e.clientX, y: e.clientY});
    };
    el.addEventListener("click", onClick);
    el.addEventListener("contextmenu", onContextMenu);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("contextmenu", onContextMenu);
    };
  }, [byId, setExpandedKeys, setSelectedKeys]);

  // Context-menu targets: the right-clicked node (or the home root for blank
  // space) and the folder that would receive a new file/folder.
  const menuNode = menu?.key ? byId.get(menu.key) ?? null : null;
  const menuCreateParent = menuNode
    ? menuNode.type === "dir"
      ? menuNode.id
      : parentKeyOf(menuNode.id)
    : HOME_DIR_ID;

  const copyPath = useCallback(async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
    } catch {
      // Fallback for non-secure contexts where the async API is unavailable.
      const ta = document.createElement("textarea");
      ta.value = path;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  }, []);

  // ── Drag & drop: move files/folders between directories ──
  /** Transient move-failure banner (null = hidden); successes are silent. */
  const [dndNotice, setDndNotice] = useState<string | null>(null);
  const dndTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dndBusy = useRef(false);

  const flashDndNotice = useCallback((text: string) => {
    setDndNotice(text);
    if (dndTimer.current) clearTimeout(dndTimer.current);
    dndTimer.current = setTimeout(() => setDndNotice(null), 4000);
  }, []);
  useEffect(
    () => () => {
      if (dndTimer.current) clearTimeout(dndTimer.current);
    },
    [],
  );

  /** Resolve where a drop lands and move the dragged nodes there. */
  const handleDrop = useCallback(
    async (keys: Set<Key>, targetKey: string, dropPosition: string) => {
      if (dndBusy.current) return;
      const nameOf = (id: string) => byId.get(id)?.name ?? id.split("/").pop() ?? id;
      // "on" a directory (or the home root) → move into it; "on" a file or
      // before/after a row → move into that row's parent directory.
      const targetNode = byId.get(targetKey);
      const targetParent =
        dropPosition === "on" && (targetNode?.type === "dir" || targetKey === HOME_DIR_ID)
          ? targetKey
          : parentKeyOf(targetKey);
      const relTarget = targetParent === HOME_DIR_ID ? "" : targetParent;
      dndBusy.current = true;
      let moved = 0;
      const errors: string[] = [];
      for (const rawKey of keys) {
        const id = String(rawKey);
        if (id === targetParent || targetParent.startsWith(id + "/")) {
          errors.push(`「${nameOf(id)}」不能移动到自身或其子目录`);
          continue;
        }
        const name = nameOf(id);
        const to = relTarget ? `${relTarget}/${name}` : name;
        if (to === id) continue; // dropped back onto its own location
        try {
          await workspaceApi.moveFile(id, to);
          moved += 1;
        } catch (e) {
          errors.push(`「${name}」${mapMoveError(e instanceof Error ? e.message : "移动失败")}`);
        }
      }
      dndBusy.current = false;
      if (moved > 0) {
        // A preview of a moved-away file must not survive the refresh.
        if (
          previewPath != null &&
          [...keys].some((k) => {
            const id = String(k);
            return previewPath === id || previewPath.startsWith(id + "/");
          })
        ) {
          closePreview();
        }
        await load(true);
      }
      if (errors.length) {
        flashDndNotice(errors.join("；"));
      }
    },
    [byId, closePreview, flashDndNotice, load, previewPath],
  );

  const {dragAndDropHooks} = useDragAndDrop({
    getItems: (keys) => [...keys].map((k) => ({"text/plain": String(k)})),
    onMove: (state) => {
      void handleDrop(state.keys, String(state.target.key), state.target.dropPosition);
    },
    renderDropIndicator: (target) => (
      <DropIndicator className="h-0.5 rounded-full bg-accent" target={target} />
    ),
  });

  return (
    <div className="bg-background flex h-full w-full flex-col">
      <div className="border-border bg-background sticky top-0 z-10 flex items-center gap-2 border-b px-3 py-2">
        <FolderTree className="text-muted size-4" />
        <span className="text-foreground text-sm font-semibold">工作区</span>
        <span className="flex-1" />
        <Tooltip delay={0}>
          <Button
            aria-label="刷新"
            isDisabled={ws.refreshing}
            isIconOnly
            size="sm"
            variant="ghost"
            onPress={() => void ws.handleRefresh()}
          >
            <ArrowRotateRight className={`size-4 ${ws.refreshing ? "animate-spin" : ""}`} />
          </Button>
          <Tooltip.Content placement="bottom">
            <span className="text-xs">刷新</span>
          </Tooltip.Content>
        </Tooltip>
      </div>

      <Tabs
        className="flex min-h-0 flex-1 flex-col"
        onSelectionChange={(key) => ws.setTab(String(key))}
        selectedKey={ws.tab}
      >
        <Tabs.List className="shrink-0">
          <Tabs.Tab id="dirs">目录</Tabs.Tab>
          <Tabs.Tab id="term">终端</Tabs.Tab>
          {/* The preview tab only exists while a file is open. */}
          {ws.previewPath != null && <Tabs.Tab id="preview">预览</Tabs.Tab>}
        </Tabs.List>

        <Tabs.Panel className="min-h-0 flex-1 overflow-y-auto" id="dirs">
          {dndNotice ? (
            <div
              role="status"
              className="text-danger border-danger/40 bg-danger/10 mx-2 mt-2 rounded-md border px-3 py-1.5 text-xs"
            >
              {dndNotice}
            </div>
          ) : null}
          {ws.error ? (
            <div className="text-muted flex flex-col items-center gap-2 px-4 py-8 text-center text-sm">
              <span>{ws.error}</span>
              <Button size="sm" variant="secondary" onPress={() => void ws.handleRefresh()}>
                重试
              </Button>
            </div>
          ) : ws.tree === null ? (
            <div className="text-muted space-y-1 p-3">
              {[80, 60, 70, 50, 65].map((w, i) => (
                <div
                  key={i}
                  className="h-4 animate-pulse rounded bg-muted"
                  style={{width: `${w}%`, marginLeft: i % 3 === 1 ? "12px" : 0}}
                />
              ))}
            </div>
          ) : ws.tree.length === 0 ? (
            <div className="text-muted px-4 py-8 text-center text-sm">
              工作区还是空的，和 Cortex 聊天或上传文件后会出现在这里。
            </div>
          ) : (
            // h-full so right-clicks on the blank area below the rows land on
            // the wrapper and get the root-level menu (new file/folder/refresh).
            <div ref={treeWrapRef} className="h-full">
              <FileTree
                aria-label="工作区目录"
                dragAndDropHooks={dragAndDropHooks}
              expandedKeys={ws.expandedKeys}
              items={treeItems}
              onExpandedChange={(keys) =>
                ws.setExpandedKeys(Array.from(keys, String))
              }
              onSelectionChange={handleSelectionChange}
              selectedKeys={ws.selectedKeys}
              selectionBehavior="replace"
              selectionMode="single"
              size="sm"
            >
              {function renderItem(item: WsNode) {
                const isDir = item.type === "dir";
                return (
                  <FileTree.Item
                    dragIcon={false}
                    icon={
                      item.id === HOME_DIR_ID ? (
                        <House className="text-accent size-4" />
                      ) : isDir ? (
                        ({isExpanded}) =>
                          isExpanded ? (
                            <FolderOpen className="text-accent size-4" />
                          ) : (
                            <Folder className="text-accent size-4" />
                          )
                      ) : (
                        <FileIcon name={item.name} />
                      )
                    }
                    id={item.id}
                    textValue={item.name}
                    title={item.name}
                  >
                    {item.children?.length ? (
                      <Collection items={item.children}>{renderItem}</Collection>
                    ) : null}
                  </FileTree.Item>
                );
              }}
              </FileTree>
            </div>
          )}
        </Tabs.Panel>

        <Tabs.Panel className="min-h-0 flex-1" id="term">
          <WorkspaceTerminal
            entries={ws.termEntries}
            navHistory={ws.navTermHistory}
            onRun={ws.runCommand}
            running={ws.termRunning}
          />
        </Tabs.Panel>

        {ws.previewPath != null && (
          <Tabs.Panel className="min-h-0 flex-1" id="preview">
            <PreviewPanel nonce={ws.previewNonce} path={ws.previewPath} result={ws.previewResult} />
          </Tabs.Panel>
        )}
      </Tabs>

      <TreeContextMenu
        menu={menu}
        menuNode={menuNode}
        onClose={() => setMenu(null)}
        onCreate={(kind) => {
          setMenu(null);
          ws.startCreate(kind, menuCreateParent);
        }}
        onPreview={() => {
          setMenu(null);
          if (menuNode?.type === "file") openPreview(menuNode.id, pathname ?? "/new");
        }}
        onDownload={() => {
          setMenu(null);
          if (menuNode?.type === "file")
            window.open(workspaceApi.downloadUrl(menuNode.id), "_blank", "noopener");
        }}
        onCopyPath={() => {
          setMenu(null);
          if (menu?.key) void copyPath(menu.key);
        }}
        onRefresh={() => {
          setMenu(null);
          void ws.handleRefresh();
        }}
        onDelete={() => {
          setMenu(null);
          if (menuNode) ws.requestDelete(menuNode.id, menuNode.type === "dir");
        }}
      />

      {ws.pendingDelete ? (
        <AlertDialog.Backdrop
          isOpen
          onOpenChange={(open) => {
            if (!open && !ws.deleteBusy) ws.setPendingDelete(null);
          }}
        >
          <AlertDialog.Container>
            <AlertDialog.Dialog className="sm:max-w-[400px]">
              <AlertDialog.Header>
                <AlertDialog.Icon status="danger">
                  <TrashBin className="size-5" />
                </AlertDialog.Icon>
                <AlertDialog.Heading>
                  删除「{ws.pendingDelete.path.split("/").pop()}」？
                </AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>
                  {ws.pendingDelete.isDir
                    ? "该文件夹及其全部内容将被永久删除，此操作无法撤销。"
                    : "该文件将被永久删除，此操作无法撤销。"}
                </p>
                {ws.deleteError ? (
                  <p className="text-danger mt-2 text-xs">{ws.deleteError}</p>
                ) : null}
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button
                  isDisabled={ws.deleteBusy}
                  slot="close"
                  variant="tertiary"
                  onPress={() => ws.setPendingDelete(null)}
                >
                  取消
                </Button>
                <Button isPending={ws.deleteBusy} variant="danger" onPress={() => void ws.confirmDelete()}>
                  删除
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      ) : null}

      {ws.createDraft ? (
        <CreateNameDialog
          draft={ws.createDraft}
          parentName={
            ws.createDraft.parentKey === HOME_DIR_ID
              ? "家目录"
              : (byId.get(ws.createDraft.parentKey)?.name ?? ws.createDraft.parentKey)
          }
          onChange={(patch) => ws.setCreateDraft((d) => (d ? {...d, ...patch} : d))}
          onClose={() => ws.setCreateDraft(null)}
          onConfirm={() => void ws.confirmCreate()}
        />
      ) : null}
    </div>
  );
}

// ── 右键菜单 ────────────────────────────────────────────────────────────────

interface TreeContextMenuProps {
  /** null = closed; otherwise the right-clicked node id + cursor point. */
  menu: {key: string | null; x: number; y: number} | null;
  menuNode: WsNode | null;
  onClose: () => void;
  onCreate: (kind: "file" | "dir") => void;
  onPreview: () => void;
  onDownload: () => void;
  onCopyPath: () => void;
  onRefresh: () => void;
  onDelete: () => void;
}

/**
 * Right-click menu for the directory tree.
 *
 * The tree has many dynamic rows, so none of them can be a ContextMenu.Trigger
 * of its own. The parent instead captures `contextmenu` on the tree wrapper
 * (native listener, same pattern as the row-click handler) and opens this
 * controlled menu. The invisible 1px trigger is pinned to the cursor point,
 * so the popover — which anchors to its trigger — appears where the user
 * right-clicked.
 */
function TreeContextMenu({
  menu,
  menuNode,
  onClose,
  onCreate,
  onPreview,
  onDownload,
  onCopyPath,
  onRefresh,
  onDelete,
}: TreeContextMenuProps) {
  const isFile = menuNode?.type === "file";
  const onBlank = menu != null && menu.key == null;
  return (
    <ContextMenu open={menu != null} onOpenChange={(open) => !open && onClose()}>
      <ContextMenu.Trigger
        className="pointer-events-none fixed h-px w-px opacity-0"
        style={menu ? {left: menu.x, top: menu.y} : {left: -100, top: -100}}
      >
        {null}
      </ContextMenu.Trigger>
      <ContextMenu.Popover>
        <ContextMenu.Menu>
          <ContextMenu.Item
            textValue="新建文件"
            onAction={() => onCreate("file")}
          >
            <FilePlus className="text-muted size-4" />
            <Label>新建文件</Label>
          </ContextMenu.Item>
          <ContextMenu.Item
            textValue="新建文件夹"
            onAction={() => onCreate("dir")}
          >
            <FolderPlus className="text-muted size-4" />
            <Label>新建文件夹</Label>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          {isFile ? (
            <>
              <ContextMenu.Item textValue="预览" onAction={onPreview}>
                <Eye className="text-muted size-4" />
                <Label>预览</Label>
              </ContextMenu.Item>
              <ContextMenu.Item textValue="下载" onAction={onDownload}>
                <FileArrowDown className="text-muted size-4" />
                <Label>下载</Label>
              </ContextMenu.Item>
            </>
          ) : null}
          {menu?.key ? (
            <>
              <ContextMenu.Item textValue="复制路径" onAction={onCopyPath}>
                <Copy className="text-muted size-4" />
                <Label>复制路径</Label>
              </ContextMenu.Item>
              <ContextMenu.Separator />
              <ContextMenu.Item textValue="删除" variant="danger" onAction={onDelete}>
                <TrashBin className="text-danger size-4" />
                <Label>删除</Label>
              </ContextMenu.Item>
            </>
          ) : null}
          {onBlank ? (
            <ContextMenu.Item textValue="刷新" onAction={onRefresh}>
              <ArrowRotateRight className="text-muted size-4" />
              <Label>刷新</Label>
            </ContextMenu.Item>
          ) : null}
        </ContextMenu.Menu>
      </ContextMenu.Popover>
    </ContextMenu>
  );
}

// ── 新建文件/文件夹命名对话框 ─────────────────────────────────────────────────

interface CreateNameDialogProps {
  draft: WsCreateDraft;
  /** Display name of the parent folder, for the hint line. */
  parentName: string;
  onChange: (patch: Partial<WsCreateDraft>) => void;
  onClose: () => void;
  onConfirm: () => void;
}

function CreateNameDialog({draft, parentName, onChange, onClose, onConfirm}: CreateNameDialogProps) {
  const isFile = draft.kind === "file";
  return (
    <Modal.Backdrop
      isDismissable={!draft.busy}
      isOpen
      onOpenChange={(open) => {
        if (!open && !draft.busy) onClose();
      }}
    >
      <Modal.Container>
        <Modal.Dialog className="sm:max-w-[400px]">
          <Modal.Header>
            <span className="bg-accent/15 text-accent flex size-9 shrink-0 items-center justify-center rounded-full">
              {isFile ? <FilePlus className="size-4" /> : <FolderPlus className="size-4" />}
            </span>
            <Modal.Heading>{isFile ? "新建文件" : "新建文件夹"}</Modal.Heading>
            <span className="flex-1" />
            <Modal.CloseTrigger isDisabled={draft.busy} />
          </Modal.Header>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            <Modal.Body>
              <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="ws-create-name">
                名称
              </Label>
              <Input
                autoFocus
                id="ws-create-name"
                name="name"
                placeholder={isFile ? "例如 notes.md" : "例如 research"}
                value={draft.name}
                onChange={(e) => onChange({name: e.target.value, error: null})}
                onFocus={(e) => e.currentTarget.select()}
              />
              {draft.error ? (
                <p className="text-danger mt-1.5 text-xs">{draft.error}</p>
              ) : (
                <p className="text-muted mt-1.5 text-xs">将创建在「{parentName}」下</p>
              )}
            </Modal.Body>
            <Modal.Footer>
              <Button isDisabled={draft.busy} variant="tertiary" onPress={onClose}>
                取消
              </Button>
              <Button
                isDisabled={draft.busy || !draft.name.trim()}
                isPending={draft.busy}
                type="submit"
              >
                创建
              </Button>
            </Modal.Footer>
          </form>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

// ── 终端 ────────────────────────────────────────────────────────────────────

interface TermEntry {
  id: number;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  error?: string;
  pending: boolean;
}

interface WorkspaceTerminalProps {
  entries: TermEntry[];
  running: boolean;
  onRun: (command: string) => void;
  /** Returns the input text to show after ArrowUp/Down, or null when N/A. */
  navHistory: (dir: -1 | 1) => string | null;
}

/**
 * The terminal draft, kept OUTSIDE the React tree as a tiny external store.
 *
 * Why not component state: the lifted state in ChatShell made every keystroke
 * re-render the whole shell (typing lag), and the panel remounts on tab
 * switches + responsive breakpoint changes, so local state would be lost.
 *
 * Why not "push up on unmount": a replacing instance renders BEFORE the
 * outgoing instance's unmount cleanup runs, and branch switches / StrictMode
 * double-mounts produce extra instances whose pushes clobber the real draft.
 *
 * A module store read via useSyncExternalStore fixes all of it: keystrokes
 * only notify the one mounted terminal (subtree re-render), and any new
 * instance — whenever it mounts — reads the current draft on first render.
 */
const termDraftStore = {
  value: "",
  listeners: new Set<() => void>(),
};
function termDraftSubscribe(listener: () => void): () => void {
  termDraftStore.listeners.add(listener);
  return () => {
    termDraftStore.listeners.delete(listener);
  };
}
function termDraftGetSnapshot(): string {
  return termDraftStore.value;
}
function termDraftGetServerSnapshot(): string {
  return "";
}
function commitTermDraft(value: string) {
  if (value === termDraftStore.value) return;
  termDraftStore.value = value;
  termDraftStore.listeners.forEach((listener) => listener());
}

/** One command + its output. Memoized so keystrokes don't re-render history. */
const TermEntryRow = memo(function TermEntryRow({entry}: {entry: TermEntry}) {
  return (
    <div className="mb-3 font-mono text-xs leading-5">
      <div className="text-accent whitespace-pre-wrap break-all">$ {entry.command}</div>
      {entry.pending ? (
        <div className="text-muted">运行中…</div>
      ) : (
        <>
          {entry.stdout ? (
            <pre className="text-foreground mt-1 whitespace-pre-wrap break-all">{entry.stdout}</pre>
          ) : null}
          {entry.stderr ? (
            <pre className="text-danger mt-1 whitespace-pre-wrap break-all">{entry.stderr}</pre>
          ) : null}
          {entry.error ? (
            <div className="text-danger mt-1">{entry.error}</div>
          ) : (
            <div className="text-muted text-[10px]">
              exit {entry.exitCode ?? "?"} · {entry.durationMs}ms
              {entry.timedOut ? " · 超时" : ""}
            </div>
          )}
        </>
      )}
    </div>
  );
});

function WorkspaceTerminal({
  entries,
  navHistory,
  onRun,
  running,
}: WorkspaceTerminalProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Draft lives in the module store (see termDraftStore): keystrokes only
  // re-render this subtree, and the value survives tab switches + remounts.
  const draft = useSyncExternalStore(
    termDraftSubscribe,
    termDraftGetSnapshot,
    termDraftGetServerSnapshot,
  );
  const setDraft = commitTermDraft;

  // Keep the newest output in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries]);

  const submit = () => {
    if (running || !draft.trim()) return;
    onRun(draft);
    setDraft("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const value = navHistory(e.key === "ArrowUp" ? -1 : 1);
      if (value != null) {
        e.preventDefault();
        setDraft(value);
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
        {entries.length === 0 ? (
          <div className="text-muted space-y-1 px-2 py-4 text-xs leading-5">
            <p>命令在你的隔离工作区容器内执行（bash）。</p>
            <p>每条命令独立运行，无持久会话，超时 20 秒。</p>
            <p className="pt-1">
              试试：<code className="text-foreground font-mono">ls -la</code>
            </p>
          </div>
        ) : (
          entries.map((entry) => <TermEntryRow key={entry.id} entry={entry} />)
        )}
      </div>
      <form
        className="border-border shrink-0 border-t bg-background-secondary/50"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex items-center gap-2 px-2 py-2">
          <span className="text-accent shrink-0 font-mono text-xs">$</span>
          <input
            aria-label="终端命令"
            className="text-foreground min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-muted"
            disabled={running}
            onKeyDown={handleKeyDown}
            placeholder="输入命令，如 ls -la"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Tooltip delay={0}>
            <Button
              aria-label="运行命令"
              isDisabled={running || !draft.trim()}
              isIconOnly
              size="sm"
              type="submit"
              variant="ghost"
            >
              <Terminal className="size-4" />
            </Button>
            <Tooltip.Content placement="top">
              <span className="text-xs">运行（Enter）</span>
            </Tooltip.Content>
          </Tooltip>
        </div>
      </form>
    </div>
  );
}

// ── 预览 ────────────────────────────────────────────────────────────────────

interface PreviewPanelProps {
  path: string | null;
  /** Bump to force a refetch of the current file. */
  nonce: number;
  /** Fetched at panel level (survives tab unmounts). */
  result: PreviewResult | null;
}

interface PreviewResult {
  path: string;
  nonce: number;
  file: WorkspaceFilePreview | null;
  error: string | null;
}

/** Image preview with loading / broken-file states (browser decodes natively). */
function ImagePreview({name, nonce, url}: {name: string; nonce: number; url: string}) {
  const [status, setStatus] = useState<"loading" | "ok" | "error">("loading");

  // Refresh bumps `nonce` (img src is unchanged) — reset so the spinner returns.
  useEffect(() => {
    setStatus("loading");
  }, [url, nonce]);

  if (status === "error") {
    return (
      <div className="text-muted flex min-h-80 flex-col items-center justify-center gap-1 px-4 text-center text-sm">
        <span>图片加载失败，文件可能已损坏</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-80 items-center justify-center">
      {status === "loading" && <span className="text-muted text-sm">加载中…</span>}
      <img
        key={`${url}#${nonce}`}
        src={url}
        alt={name}
        onLoad={() => setStatus("ok")}
        onError={() => setStatus("error")}
        className="max-h-full max-w-full rounded object-contain"
      />
    </div>
  );
}

/**
 * Office preview: the server converts to PDF on first request (a few
 * seconds), so warm the conversion with a HEAD request and show progress;
 * the iframe then loads the cached PDF instantly.
 */
function OfficePreview({name, nonce, path}: {name: string; nonce: number; path: string}) {
  const [state, setState] = useState<"converting" | "ready" | "error">("converting");
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    setState("converting");
    fetch(workspaceApi.previewUrl(path), {method: "HEAD", cache: "no-store"})
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {error?: string} | null;
          setMessage(data?.error ?? `转换失败 (${res.status})`);
          setState("error");
        } else {
          setState("ready");
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setMessage(e instanceof Error ? e.message : "转换失败");
        setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [path, nonce]);

  const url = workspaceApi.previewUrl(path);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{message}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div className="relative h-full min-h-80 w-full">
      {state === "converting" && (
        <div className="text-muted absolute inset-0 flex flex-col items-center justify-center gap-1 px-4 text-center text-sm">
          <span>正在转换为 PDF，首次预览约需几秒…</span>
        </div>
      )}
      {state === "ready" && (
        <iframe
          key={`${url}#${nonce}`}
          src={url}
          title={name}
          className="border-border bg-background h-full w-full rounded-md border"
        />
      )}
    </div>
  );
}

function PreviewPanel({nonce, path, result}: PreviewPanelProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Track the browser fullscreen state (Esc exits natively).
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void boxRef.current?.requestFullscreen().catch(() => {
        /* fullscreen unavailable (e.g. blocked) — ignore */
      });
    }
  }, []);

  // Only trust the result fetched for the currently open path + refresh generation.
  const fresh = result && result.path === path && result.nonce === nonce ? result : null;
  const current = fresh?.file ?? null;
  const error = fresh?.error ?? null;
  const loading = path != null && current == null && error == null;
  const fileName = path?.split("/").pop() ?? "";
  const isImage = isImageFile(fileName);
  const isPdf = isPdfFile(fileName);
  const isOffice = isOfficeFile(fileName);
  // JSON fetch is still used for the size; unknown (0) counts as "small enough".
  const binaryTooLarge = isImage
    ? (current?.size ?? 0) > IMAGE_PREVIEW_MAX
    : isPdf
      ? (current?.size ?? 0) > PDF_PREVIEW_MAX
      : isOffice
        ? (current?.size ?? 0) > OFFICE_PREVIEW_MAX
        : false;

  return (
    <div ref={boxRef} className="ws-preview-box flex h-full min-h-0 flex-col">
      {path == null ? (
        <div className="text-muted flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center text-sm">
          <span>还没有选择文件</span>
          <span className="text-xs">在「目录」标签中点击文件即可预览</span>
        </div>
      ) : (
        <>
          <div className="border-border flex shrink-0 items-center gap-2 border-b px-3 py-2">
            <FileIcon name={fileName} />
            <span className="text-foreground min-w-0 truncate text-sm font-semibold">{fileName}</span>
            <span className="text-muted shrink-0 text-xs">{formatBytes(current?.size)}</span>
            <span className="flex-1" />
            <Tooltip delay={0}>
              <Button
                aria-label="下载文件"
                isIconOnly
                size="sm"
                variant="secondary"
                onPress={() => window.open(workspaceApi.downloadUrl(path), "_blank", "noopener")}
              >
                <ArrowDownToLine className="size-4" />
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">下载</span>
              </Tooltip.Content>
            </Tooltip>
            <Tooltip delay={0}>
              <Button
                aria-label={isFullscreen ? "退出全屏" : "全屏显示"}
                isIconOnly
                size="sm"
                variant="ghost"
                onPress={toggleFullscreen}
              >
                {isFullscreen ? (
                  <ChevronsCollapseUpRight className="size-4" />
                ) : (
                  <ChevronsExpandUpRight className="size-4" />
                )}
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">
                  {isFullscreen ? "退出全屏（Esc）" : "全屏显示"}
                </span>
              </Tooltip.Content>
            </Tooltip>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {isImage || isPdf || isOffice ? (
              binaryTooLarge ? (
                <div className="text-muted flex h-32 items-center justify-center px-4 text-center text-sm">
                  {isImage
                    ? "图片过大（超过 20MB），暂不在线预览，可下载后查看"
                    : isOffice
                      ? "Office 文件过大（超过 50MB），暂不在线预览，可下载后查看"
                      : "PDF 过大（超过 100MB），暂不在线预览，可下载后查看"}
                </div>
              ) : isImage ? (
                <ImagePreview name={fileName} nonce={nonce} url={workspaceApi.previewUrl(path)} />
              ) : isOffice ? (
                <OfficePreview name={fileName} nonce={nonce} path={path} />
              ) : (
                <iframe
                  src={workspaceApi.previewUrl(path)}
                  title={fileName}
                  className="border-border bg-background h-full min-h-80 w-full rounded-md border"
                />
              )
            ) : loading ? (
              <div className="text-muted flex h-32 items-center justify-center text-sm">加载中…</div>
            ) : error ? (
              <div className="text-danger-soft-foreground bg-danger-soft flex h-32 items-center justify-center rounded-md px-4 text-sm">
                {error}
              </div>
            ) : current?.notice ? (
              <div className="text-muted flex h-32 items-center justify-center px-4 text-center text-sm">
                {current.notice}
              </div>
            ) : current?.content != null && isMarkdown(fileName) ? (
              <div className="prose-sm">
                <Markdown>{current.content}</Markdown>
              </div>
            ) : current?.content != null ? (
              <pre className="text-foreground border-border bg-background-secondary rounded-md p-3 font-mono text-xs leading-5">
                {current.content}
              </pre>
            ) : (
              <div className="text-muted flex h-32 items-center justify-center text-sm">
                暂无内容
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
