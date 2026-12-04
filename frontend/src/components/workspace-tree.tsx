"use client";

import {
  ArrowDownToLine,
  ArrowRotateRight,
  ArrowUpFromLine,
  ChevronsCollapseUpRight,
  ChevronsExpandUpRight,
  Copy,
  Database,
  Eye,
  File as FileOutline,
  FileArrowDown,
  FileCode,
  FileLetterP,
  FileLetterW,
  FileLetterX,
  FilePlus,
  FileText,
  FileZipper,
  Filmstrip,
  Font,
  Folder,
  FolderArrowUp,
  FolderOpen,
  FolderPlus,
  FolderTree,
  House,
  MusicNote,
  Picture,
  Terminal,
  TrashBin,
  Video,
} from "@gravity-ui/icons";
import {AlertDialog, Button, Input, Label, Modal, Tabs, Tooltip} from "@heroui/react";
import {ContextMenu, FileTree, useAppLayout} from "@heroui-pro/react";
import {Markdown} from "@heroui-pro/react/markdown";
import {usePathname} from "next/navigation";
import * as pdfjsLib from "pdfjs-dist";
import * as XLSX from "xlsx";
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
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type {Key} from "react";

import {WORKSPACE_REF_MIME, WORKSPACE_TREE_CHANGED_EVENT, workspaceApi} from "../lib/api";
import type {WorkspaceFilePreview, WorkspaceTreeNode} from "../lib/api";
import {docxToHtml} from "../lib/docx-preview";

// pdf.js renders PDFs in the browser (no reliance on the browser's built-in
// PDF plugin, which some browsers refuse to run inside iframes). Its heavy
// page rasterization runs in a worker; Next bundles the worker referenced
// this way as a static asset.
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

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

/** Translate the backend's English error strings for the delete endpoint. */
function mapDeleteError(message: string): string {
  if (/not found/i.test(message)) return "文件或文件夹已不存在";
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

/** A dropped file with the folder path it should be written under. */
type DroppedItem = {file: File; relPath: string};

/** Minimal structural type for the (deprecated but universal) FileSystemEntry API. */
interface FsEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file: (cb: (f: File) => void, err?: (e: Error) => void) => void;
  createReader: () => {
    readEntries: (cb: (entries: FsEntry[]) => void, err?: (e: Error) => void) => void;
  };
}

/**
 * Flatten a dropped FileSystemEntry (file or directory) into (file, relPath)
 * pairs, recursing into directories so OS folder drags keep their structure.
 */
function entryToFiles(entry: FsEntry, prefix = ""): Promise<DroppedItem[]> {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file((f) => resolve([{file: f, relPath: `${prefix}${f.name}`}]), () => resolve([]));
      return;
    }
    if (!entry.isDirectory) {
      resolve([]);
      return;
    }
    const reader = entry.createReader();
    const all: FsEntry[] = [];
    const drain = () =>
      reader.readEntries(
        (batch) => {
          if (!batch.length) {
            Promise.all(all.map((en) => entryToFiles(en, `${prefix}${entry.name}/`))).then(
              (lists) => resolve(lists.flat()),
            );
          } else {
            all.push(...batch);
            drain(); // readEntries caps at 100 entries per call
          }
        },
        () => resolve([]),
      );
    drain();
  });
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

/** Spreadsheets we can render natively in the browser (SheetJS) — no
 *  server-side conversion, so the preview shows the original file. */
function isSheetFile(name: string): boolean {
  return /\.(xlsx?|csv|tsv)$/i.test(name);
}

/** .docx renders natively in the browser (mammoth → HTML) — no conversion.
 *  Other Office formats (.doc/.pptx/…) still go through the LibreOffice PDF
 *  path, then render via pdf.js. */
function isDocxFile(name: string): boolean {
  return /\.docx$/i.test(name);
}

/** Binary previews above these sizes would strain the browser tab. */
const IMAGE_PREVIEW_MAX = 20 * 1024 * 1024;
const PDF_PREVIEW_MAX = 100 * 1024 * 1024;
const OFFICE_PREVIEW_MAX = 50 * 1024 * 1024;

/**
 * File icon by type, colored like OS file managers (Excel = green,
 * Word = blue, PDF = red, …). Unknown types fall back to the muted
 * generic file outline.
 */
const FILE_GLYPHS: {exts: string[]; Icon: typeof FileOutline; cls: string}[] = [
  {exts: ["xlsx", "xls", "csv", "tsv", "ods", "numbers"], Icon: FileLetterX, cls: "text-emerald-500"},
  {exts: ["doc", "docx", "dot", "rtf", "odt", "pages"], Icon: FileLetterW, cls: "text-blue-500"},
  {exts: ["ppt", "pptx", "pps", "pot", "potx", "key", "odp"], Icon: Filmstrip, cls: "text-orange-500"},
  {exts: ["pdf"], Icon: FileLetterP, cls: "text-red-500"},
  {exts: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "heic", "avif", "tif", "tiff"], Icon: Picture, cls: "text-violet-500"},
  {exts: ["mp4", "mov", "avi", "mkv", "webm", "flv", "wmv", "m4v", "mpg", "mpeg"], Icon: Video, cls: "text-rose-500"},
  {exts: ["mp3", "wav", "flac", "ogg", "m4a", "aac", "wma", "opus", "mid", "midi"], Icon: MusicNote, cls: "text-fuchsia-500"},
  {exts: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "iso", "dmg"], Icon: FileZipper, cls: "text-amber-500"},
  {exts: ["db", "sqlite", "sqlite3", "sql", "mdb", "accdb"], Icon: Database, cls: "text-indigo-400"},
  {exts: ["py", "js", "jsx", "ts", "tsx", "mjs", "cjs", "json", "yaml", "yml", "toml", "ini", "cfg", "env", "sh", "bash", "css", "scss", "less", "html", "htm", "xml", "c", "cc", "cpp", "h", "hpp", "cs", "go", "rs", "java", "php", "rb", "swift", "kt", "lua", "r"], Icon: FileCode, cls: "text-cyan-500"},
  {exts: ["ttf", "otf", "woff", "woff2", "eot"], Icon: Font, cls: "text-teal-500"},
  {exts: ["txt", "md", "markdown", "log", "rst"], Icon: FileText, cls: "text-slate-400"},
];

function FileIcon({name}: {name: string}) {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const glyph = FILE_GLYPHS.find((g) => g.exts.includes(ext));
  const Icon = glyph?.Icon ?? FileOutline;
  return <Icon className={`${glyph?.cls ?? "text-muted"} size-4`} />;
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
  /** Serialized tree of the last successful load — change detection for the
   *  WORKSPACE_TREE_CHANGED_EVENT broadcast (listeners: the composer's @ menu). */
  const lastTreeJson = useRef("");

  const load = useCallback(async (silent = false) => {
    const id = ++requestId.current;
    try {
      const nodes = toWsNodes(await workspaceApi.tree());
      if (id !== requestId.current) return;
      setTree(nodes);
      setError(null);
      // Tell other views (the composer's @ menu) when the content actually
      // changed — polls that see no change stay silent.
      const json = JSON.stringify(nodes);
      if (json !== lastTreeJson.current) {
        lastTreeJson.current = json;
        window.dispatchEvent(new Event(WORKSPACE_TREE_CHANGED_EVENT));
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
          liveOut: "",
          liveErr: "",
        },
      ]);
      try {
        const res = await workspaceApi.exec(cmd, (chunk) => {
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
        await workspaceApi.deleteFile(path);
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
  }, [pendingDelete, deleteBusy, load, previewPath, closePreview]);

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
        await workspaceApi.uploadFiles(items, destDir);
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
    [uploading, load, setExpandedKeys],
  );

  return {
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

/**
 * Right-hand workspace panel, split into tabs:
 * 目录 (directory tree) · 终端 (one-shot shell) · 预览 (file preview,
 * fullscreen-able). The agent's TODO checklist lives in the TaskPanel
 * docked above the composer (see task-panel.tsx), not here.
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
    uploadFilesTo,
    requestDelete,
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

  // ── Upload pickers (files / folder) ─────────────────────────────────────
  // Hidden <input type=file>; the context menu / header buttons set
  // `uploadTarget` (the destination dir, "" = root) and click the matching one.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [uploadTarget, setUploadTarget] = useState<string | null>(null);

  const openPicker = useCallback((kind: "files" | "folder", dest: string) => {
    setUploadTarget(dest);
    (kind === "files" ? fileInputRef : folderInputRef).current?.click();
  }, []);

  const onFilesPicked = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = ""; // allow re-picking the same files
      const dest = uploadTarget;
      setUploadTarget(null);
      if (dest == null || !files.length) return;
      // webkitRelativePath is set for folder-picker selections
      // ("pickedFolder/sub/file.txt"); plain multi-file picks are flat.
      const items = files.map((f) => ({
        file: f,
        relPath: (f as File & {webkitRelativePath?: string}).webkitRelativePath || f.name,
      }));
      void ws.uploadFilesTo(dest, items);
    },
    [uploadTarget, ws],
  );

  // ── Drag & drop upload from the OS ───────────────────────────────────────
  // External drags carry "Files" in dataTransfer.types; internal tree drags
  // carry only "text/plain" (react-aria's DnD), so the two never collide:
  // this handler uploads OS files, react-aria keeps moving tree rows.
  /** null = no file drag over the panel; otherwise the dir that would receive it. */
  const [osDropDir, setOsDropDir] = useState<string | null>(null);
  /** Box (panel-relative) of the target dir's ROW — only that row is highlighted. */
  const [osDropRow, setOsDropRow] = useState<{
    key: string;
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);
  // The 目录 tab panel UNMOUNTS its content while another tab is active
  // (react-aria-components' TabPanel renders null when not selected), so after
  // 预览 → 切回目录 a FRESH node is mounted. Mirror the node into state: the
  // native-listener effects below depend on it and re-bind to the new node
  // (a plain useRef would keep the listeners on the detached old node,
  // silently killing dblclick / folder-toggle / drag-drop).
  const [dirsPanelEl, setDirsPanelEl] = useState<HTMLDivElement | null>(null);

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

  // Header upload buttons target the SELECTED directory (root when nothing
  // is selected) — so "upload into X" works without drag & drop: pick a
  // folder in the tree, then click 上传文件 / 上传文件夹.
  const selectedDir = useMemo(() => {
    const key = ws.selectedKeys[0];
    if (!key) return null;
    const node = byId.get(key);
    if (!node) return null; // dangling selection (node deleted since)
    const dir = node.type === "dir" ? node.id : parentKeyOf(node.id);
    return dir === HOME_DIR_ID ? "" : dir;
  }, [ws.selectedKeys, byId]);
  const uploadDestName =
    selectedDir == null || selectedDir === ""
      ? "家目录"
      : byId.get(selectedDir)?.name ?? selectedDir;

  /** Selected keys that really exist in the tree (drops the synthetic home
   * root and dangling keys) — the targets for batch delete. */
  const deleteTargetKeys = useMemo(
    () => ws.selectedKeys.filter((k) => k !== HOME_DIR_ID && byId.has(k)),
    [ws.selectedKeys, byId],
  );
  /** Open the delete confirmation for the given tree keys. */
  const requestDeleteFor = useCallback(
    (keys: string[]) => {
      requestDelete(keys.map((k) => ({path: k, isDir: byId.get(k)?.type === "dir"})));
    },
    [byId, requestDelete],
  );
  // Mirrors of the selection state for native listeners (kept out of their
  // deps so the effect doesn't re-register on every selection change).
  const selectedKeysRef = useRef<string[]>([]);
  selectedKeysRef.current = ws.selectedKeys;
  const deleteTargetKeysRef = useRef<string[]>([]);
  deleteTargetKeysRef.current = deleteTargetKeys;

  // 全部展开/折叠: every real directory that owns children (the synthetic
  // home root is always expanded and stays out of this set).
  const allDirKeys = useMemo(() => {
    const out: string[] = [];
    const walk = (list: WsNode[]) => {
      for (const node of list) {
        if (node.type === "dir" && node.children?.length) out.push(node.id);
        if (node.children) walk(node.children);
      }
    };
    if (ws.tree) walk(ws.tree);
    return out;
  }, [ws.tree]);
  const allExpanded = useMemo(() => {
    if (!allDirKeys.length) return false;
    const expanded = new Set(ws.expandedKeys);
    return allDirKeys.every((k) => expanded.has(k));
  }, [allDirKeys, ws.expandedKeys]);
  const toggleAllExpanded = useCallback(() => {
    // 折叠收起到根（家目录保持展开，其下顶层条目仍可见）；展开则铺开所有目录。
    setExpandedKeys(allExpanded ? [HOME_DIR_ID] : [HOME_DIR_ID, ...allDirKeys]);
  }, [allExpanded, allDirKeys, setExpandedKeys]);

  useEffect(() => {
    const el = dirsPanelEl;
    if (!el) return;
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");
    // Destination: hovered dir row, the parent of a hovered file row, or the
    // workspace root when hovering blank space.
    const dirForEvent = (e: DragEvent): string | null => {
      const key = (e.target as Element).closest<HTMLElement>(".file-tree__item")?.dataset.key;
      if (!key || key === HOME_DIR_ID) return "";
      const node = byId.get(key);
      if (!node) return null; // over an unknown row — decline the drop
      const dir = node.type === "dir" ? node.id : parentKeyOf(node.id);
      return dir === HOME_DIR_ID ? "" : dir;
    };
    // Box of the target dir's row (panel-relative); null when there is no
    // row to point at (empty workspace) — the fallback overlay is used.
    const rowForDir = (dir: string) => {
      const key = dir === "" ? HOME_DIR_ID : dir;
      const rowEl = el.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
      if (!rowEl) return null;
      const panel = el.getBoundingClientRect();
      const row = rowEl.getBoundingClientRect();
      return {key, top: row.top - panel.top, left: row.left - panel.left, width: row.width, height: row.height};
    };
    // All handlers are registered in the CAPTURE phase, and file drags are
    // stopped here (at the panel boundary), BEFORE any tree row sees them.
    // Why: the tree's per-row DnD (react-aria useDrop, backing row-move)
    // handles the same events at the React root — i.e. AFTER any ancestor
    // listener — and for drags it doesn't recognize (OS files) it writes
    // dataTransfer.dropEffect = "none". As the last write, that "none" wins:
    // real drags over a row show the forbidden cursor and the browser never
    // dispatches "drop". (Synthetic dispatchEvent tests can't catch this —
    // they bypass the browser's dropEffect gate.) Internal row drags carry
    // only text/plain, so hasFiles() is false and they pass through
    // untouched. e.target is already the hovered element in the capture
    // phase, so dirForEvent keeps working unchanged.
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.stopPropagation();
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e) || e.dataTransfer == null) return;
      e.stopPropagation();
      const dir = dirForEvent(e);
      if (dir == null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOsDropDir((cur) => (cur === dir ? cur : dir));
      // Re-measure only when the target dir changes — the row is static
      // while the cursor sits on it.
      const row = rowForDir(dir);
      setOsDropRow((cur) => (row && cur?.key === row.key ? cur : row));
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.stopPropagation();
      if (!el.contains(e.relatedTarget as Node | null)) {
        setOsDropDir(null);
        setOsDropRow(null);
      }
    };
    const onDrop = (e: DragEvent) => {
      const dt = e.dataTransfer;
      if (!hasFiles(e) || dt == null) return;
      e.stopPropagation();
      e.preventDefault();
      const dir = dirForEvent(e) ?? "";
      setOsDropDir(null);
      setOsDropRow(null);
      const items = Array.from(dt.items ?? []);
      const plainFiles = Array.from(dt.files ?? []); // capture: dt may null after drop
      const entries = items
        .map((it) => (it as unknown as {webkitGetAsEntry?: () => FsEntry | null}).webkitGetAsEntry?.())
        .filter((en): en is FsEntry => en != null);
      void (async () => {
        const dropped = entries.length
          ? (await Promise.all(entries.map((en) => entryToFiles(en)))).flat()
          : plainFiles.map((f) => ({file: f, relPath: f.name}));
        if (dropped.length) void uploadFilesTo(dir, dropped);
      })();
    };
    el.addEventListener("dragenter", onDragEnter, true);
    el.addEventListener("dragover", onDragOver, true);
    el.addEventListener("dragleave", onDragLeave, true);
    el.addEventListener("drop", onDrop, true);
    return () => {
      el.removeEventListener("dragenter", onDragEnter, true);
      el.removeEventListener("dragover", onDragOver, true);
      el.removeEventListener("dragleave", onDragLeave, true);
      el.removeEventListener("drop", onDrop, true);
    };
  }, [dirsPanelEl, byId, uploadFilesTo]);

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

  // Selection is controlled (see FileTree selectedKeys) so it persists and
  // can be driven by right-clicks as well. Multiple mode: plain click
  // replaces, Ctrl/Cmd+click toggles, Shift+click range-selects from the
  // last clicked row (all handled by react-aria). Selecting NEVER opens the
  // preview — a file opens in the 预览 tab on DOUBLE click (native
  // dblclick listener below), like an OS file explorer.
  const handleSelectionChange = useCallback(
    (keys: Key | Set<Key>) => {
      const list = (keys instanceof Set ? [...keys] : [keys])
        .map(String)
        .filter((k) => k && k !== "none");
      setSelectedKeys(list);
    },
    [setSelectedKeys],
  );

  // Clicking a directory row (anywhere except the chevron, which toggles on
  // its own) expands/collapses it, like an OS file explorer — except the
  // synthetic 家目录 root, which selects but never toggles: everything in
  // the workspace is nested under it, so collapsing it would empty the
  // whole tree (it read as "the workspace got hidden"). Right-clicking
  // opens our own context menu (TreeContextMenu). Both are bound as native
  // listeners (not React onClick) so they work even when React's delegated
  // event dispatch is unavailable for this subtree.
  /** Open context menu: right-clicked node id (null = blank area) + cursor point. */
  const [menu, setMenu] = useState<{key: string | null; x: number; y: number} | null>(null);
  // The tree wrapper only exists while the tree renders (loading / empty /
  // error swap it out), AND the whole 目录 panel remounts on tab switches —
  // mirror the node into state so the native listeners below re-bind to a
  // fresh node instead of dangling on the old one (see dirsPanelEl).
  const [treeWrapEl, setTreeWrapEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = treeWrapEl;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      // Ctrl/Cmd/Shift+click is building a multi-selection — react-aria's
      // selection manager owns those (toggle / range). Collapsing the
      // selection back to one row or toggling the folder here would fight
      // it, so plain clicks only.
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement;
      const chevron = target.closest(".file-tree__chevron");
      if (chevron) {
        // The home row's chevron slot hosts the 全部展开/折叠 control
        // (see renderItem) — the root itself can never collapse.
        // react-aria's own toggleKey on it is a no-op (onExpandedChange
        // re-adds the root), so routing the click here is safe.
        const chevronKey = chevron.closest<HTMLElement>(".file-tree__item")?.dataset.key;
        if (chevronKey === HOME_DIR_ID) toggleAllExpanded();
        return;
      }
      const key = target.closest<HTMLElement>(".file-tree__item")?.dataset.key;
      if (!key) return;
      if (key !== HOME_DIR_ID && byId.get(key)?.type !== "dir") return;
      // Selecting the dir row makes it the destination of the header
      // upload buttons (uploadDestName); single-click on a regular dir
      // also toggles expand, like an OS file explorer. The home root only
      // selects (see the note above this effect). (The row body is a
      // <button> — it has no handler of its own, so it must be handled
      // here.) Deferred by one tick: react-aria may answer the same click
      // with onSelectionChange("none"), which would wipe a
      // synchronously-set selection.
      setTimeout(() => setSelectedKeys([key]), 0);
      if (key !== HOME_DIR_ID) {
        setExpandedKeys((prev) =>
          prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
        );
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const key =
        (e.target as Element).closest<HTMLElement>(".file-tree__item")?.dataset.key ?? null;
      // Right-clicking a row that is part of an existing multi-selection
      // keeps the whole group selected (the menu acts on the group), like
      // OS file explorers; any other right-click narrows to that row (or
      // clears the selection on blank space).
      if (key && selectedKeysRef.current.length > 1 && selectedKeysRef.current.includes(key)) {
        setMenu({key, x: e.clientX, y: e.clientY});
        return;
      }
      setSelectedKeys(key ? [key] : []);
      setMenu({key, x: e.clientX, y: e.clientY});
    };
    // Double click on a file row opens it in the 预览 tab — single click
    // only selects (see handleSelectionChange). Folders keep their
    // single-click expand/collapse; dblclick on them is a no-op here.
    // Modifier+dblclick is left to the selection toggles (no preview).
    const onDblClick = (e: MouseEvent) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      const key = (e.target as Element).closest<HTMLElement>(".file-tree__item")?.dataset.key;
      if (!key) return;
      const node = byId.get(key);
      if (node?.type !== "file") return;
      openPreview(node.id, pathname ?? "/new");
    };
    // Delete key removes the current selection (standard file-manager
    // affordance; the confirmation dialog still gates the actual delete).
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Delete") return;
      if ((e.target as HTMLElement).closest("input, textarea, [contenteditable='true']")) return;
      const keys = deleteTargetKeysRef.current;
      if (!keys.length) return;
      e.preventDefault();
      requestDeleteFor(keys);
    };
    el.addEventListener("click", onClick);
    el.addEventListener("contextmenu", onContextMenu);
    el.addEventListener("dblclick", onDblClick);
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("contextmenu", onContextMenu);
      el.removeEventListener("dblclick", onDblClick);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, [treeWrapEl, byId, setExpandedKeys, setSelectedKeys, toggleAllExpanded, requestDeleteFor, openPreview, pathname]);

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

  // Counts for the delete confirmation (single item keeps the classic text).
  const deleteItems = ws.pendingDelete;
  const deleteDirCount = deleteItems ? deleteItems.filter((it) => it.isDir).length : 0;
  const deleteFileCount = deleteItems ? deleteItems.length - deleteDirCount : 0;

  const {dragAndDropHooks} = useDragAndDrop({
    // The custom MIME marks this as a workspace-path drag so the chat composer
    // can accept it (drop = @-reference) without colliding with plain-text drags.
    getItems: (keys) =>
      [...keys].map((k) => ({
        "text/plain": String(k),
        [WORKSPACE_REF_MIME]: String(k),
      })),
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
        {deleteTargetKeys.length > 1 ? (
          <Tooltip delay={0}>
            <Button
              aria-label={`删除选中的 ${deleteTargetKeys.length} 项`}
              isIconOnly
              size="sm"
              variant="ghost"
              onPress={() => requestDeleteFor(deleteTargetKeys)}
            >
              <TrashBin className="text-danger size-4" />
            </Button>
            <Tooltip.Content placement="bottom">
              <span className="text-xs">删除选中的 {deleteTargetKeys.length} 项</span>
            </Tooltip.Content>
          </Tooltip>
        ) : null}
        <Tooltip delay={0}>
          <Button
            aria-label={`上传文件到「${uploadDestName}」`}
            isDisabled={ws.uploading}
            isIconOnly
            size="sm"
            variant="ghost"
            onPress={() => openPicker("files", selectedDir ?? "")}
          >
            {ws.uploading ? (
              <ArrowRotateRight className="size-4 animate-spin" />
            ) : (
              <ArrowUpFromLine className="size-4" />
            )}
          </Button>
          <Tooltip.Content placement="bottom">
            <span className="text-xs">
              上传文件到「{uploadDestName}」
            </span>
          </Tooltip.Content>
        </Tooltip>
        <Tooltip delay={0}>
          <Button
            aria-label={`上传文件夹到「${uploadDestName}」`}
            isDisabled={ws.uploading}
            isIconOnly
            size="sm"
            variant="ghost"
            onPress={() => openPicker("folder", selectedDir ?? "")}
          >
            {ws.uploading ? (
              <ArrowRotateRight className="size-4 animate-spin" />
            ) : (
              <FolderArrowUp className="size-4" />
            )}
          </Button>
          <Tooltip.Content placement="bottom">
            <span className="text-xs">
              上传文件夹到「{uploadDestName}」
            </span>
          </Tooltip.Content>
        </Tooltip>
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

        {/* Flex column so the inner wrapper can GROW with a long tree:
            overflow-y-auto alone never scrolls while its child is pinned to
            h-full — the scrollbar only appears once the content exceeds the
            panel. (Terminal/preview panels keep their own internal scrollers.) */}
        <Tabs.Panel className="flex min-h-0 flex-1 flex-col overflow-y-auto" id="dirs">
          <div ref={setDirsPanelEl} className="relative flex flex-1 flex-col">
          {dndNotice ? (
            <div
              role="status"
              className="text-danger border-danger/40 bg-danger/10 mx-2 mt-2 rounded-md border px-3 py-1.5 text-xs"
            >
              {dndNotice}
            </div>
          ) : null}
          {/* The in-flight upload shows as spinners on the header upload
              buttons; only failures still surface here as a red notice. */}
          {ws.uploadNotice ? (
            <div
              role="status"
              className="text-danger border-danger/40 bg-danger/10 mx-2 mt-2 rounded-md border px-3 py-1.5 text-xs"
            >
              {ws.uploadNotice.text}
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
            // flex-1 so the wrapper fills the panel when the tree is short
            // (right-clicks on the blank area below the rows land on the
            // wrapper and get the root-level menu) yet grows with a long tree
            // so the panel's overflow-y-auto kicks in with a scrollbar.
            <div ref={setTreeWrapEl} className="flex-1">
              <FileTree
                aria-label="工作区目录"
                dragAndDropHooks={dragAndDropHooks}
              expandedKeys={ws.expandedKeys}
              items={treeItems}
              onExpandedChange={(keys) => {
                const next = Array.from(keys, String);
                // The synthetic home root can never collapse: the chevron
                // and ArrowLeft/Right keyboard both funnel through this
                // callback. Dropping it would empty the entire tree, since
                // it is the workspace root.
                ws.setExpandedKeys(next.includes(HOME_DIR_ID) ? next : [HOME_DIR_ID, ...next]);
              }}
              onSelectionChange={handleSelectionChange}
              selectedKeys={ws.selectedKeys}
              selectionBehavior="replace"
              selectionMode="multiple"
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
                    {item.id === HOME_DIR_ID ? (
                      // The root's chevron slot doubles as the 全部展开/折叠
                      // button (its clicks are routed in the native onClick
                      // above; the rotate:90deg of the always-expanded row
                      // is pinned off in globals.css).
                      <FileTree.Indicator>
                        <span title={allExpanded ? "全部折叠" : "全部展开"}>
                          {allExpanded ? (
                            <ChevronsCollapseUpRight className="size-3.5" />
                          ) : (
                            <ChevronsExpandUpRight className="size-3.5" />
                          )}
                        </span>
                      </FileTree.Indicator>
                    ) : null}
                    {item.children?.length ? (
                      <Collection items={item.children}>{renderItem}</Collection>
                    ) : null}
                  </FileTree.Item>
                );
              }}
              </FileTree>
            </div>
          )}
          {osDropRow ? (
            // Highlight ONLY the target dir's row — the rest of the panel
            // stays untouched (the old full-panel blue flood was too loud).
            // A small chip names the destination (release = upload there).
            <div
              className="pointer-events-none absolute z-20"
              style={{top: osDropRow.top, left: osDropRow.left, width: osDropRow.width, height: osDropRow.height}}
            >
              <div className="bg-accent/15 absolute inset-0 rounded-md ring-2 ring-accent" />
              <span className="border-border bg-background/95 text-foreground absolute top-full left-0 mt-0.5 block max-w-full truncate rounded px-1.5 py-0.5 text-xs shadow-sm">
                松开上传到「{osDropRow.key === HOME_DIR_ID ? "家目录" : byId.get(osDropRow.key)?.name ?? osDropRow.key}」
              </span>
            </div>
          ) : osDropDir != null ? (
            // No row to point at (empty workspace) → panel-level hint.
            <div className="border-accent bg-accent/10 pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-md border-2 border-dashed">
              <span className="bg-background/90 text-foreground rounded-md px-3 py-1.5 text-sm font-medium">
                松开上传到「{osDropDir === "" ? "家目录" : byId.get(osDropDir)?.name ?? osDropDir}」
              </span>
            </div>
          ) : null}
          </div>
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
        onUploadFiles={() => {
          setMenu(null);
          openPicker("files", menuCreateParent === HOME_DIR_ID ? "" : menuCreateParent);
        }}
        onUploadFolder={() => {
          setMenu(null);
          openPicker("folder", menuCreateParent === HOME_DIR_ID ? "" : menuCreateParent);
        }}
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
          if (!menu?.key || menu.key === HOME_DIR_ID || !menuNode) return;
          // A row right-clicked inside an active multi-selection deletes
          // the whole group; otherwise just that row.
          const keys =
            deleteTargetKeys.length > 1 && deleteTargetKeys.includes(menu.key)
              ? deleteTargetKeys
              : [menu.key];
          requestDeleteFor(keys);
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
                  {ws.pendingDelete.length === 1
                    ? `删除「${ws.pendingDelete[0].path.split("/").pop()}」？`
                    : `删除 ${ws.pendingDelete.length} 个项目？`}
                </AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>
                  {ws.pendingDelete.length === 1
                    ? ws.pendingDelete[0].isDir
                      ? "该文件夹及其全部内容将被永久删除，此操作无法撤销。"
                      : "该文件将被永久删除，此操作无法撤销。"
                    : `将永久删除${
                        deleteFileCount ? `${deleteFileCount} 个文件` : ""
                      }${deleteFileCount && deleteDirCount ? "和 " : ""}${
                        deleteDirCount ? `${deleteDirCount} 个文件夹` : ""
                      }，此操作无法撤销。${deleteDirCount ? "文件夹内的全部内容将一并删除。" : ""}`}
                </p>
                {ws.pendingDelete.length > 1 ? (
                  <ul className="text-muted mt-2 max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4 text-xs">
                    {ws.pendingDelete.slice(0, 8).map((it) => (
                      <li key={it.path} className="truncate" title={it.path}>
                        {it.path.split("/").pop()}
                      </li>
                    ))}
                    {ws.pendingDelete.length > 8 ? (
                      <li className="truncate">等 {ws.pendingDelete.length} 项…</li>
                    ) : null}
                  </ul>
                ) : null}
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

      {/* Upload pickers (opened by the header buttons / context menu).
          webkitdirectory is non-standard, hence the spread bypass. */}
      <input
        aria-hidden="true"
        className="hidden"
        multiple
        ref={fileInputRef}
        tabIndex={-1}
        type="file"
        onChange={onFilesPicked}
      />
      <input
        aria-hidden="true"
        className="hidden"
        multiple
        ref={folderInputRef}
        tabIndex={-1}
        type="file"
        {...{webkitdirectory: ""}}
        onChange={onFilesPicked}
      />
    </div>
  );
}

// ── 右键菜单 ────────────────────────────────────────────────────────────────

interface TreeContextMenuProps {
  /** null = closed; otherwise the right-clicked node id + cursor point. */
  menu: {key: string | null; x: number; y: number} | null;
  menuNode: WsNode | null;
  onClose: () => void;
  onUploadFiles: () => void;
  onUploadFolder: () => void;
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
  onUploadFiles,
  onUploadFolder,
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
          <ContextMenu.Item textValue="上传文件" onAction={onUploadFiles}>
            <ArrowUpFromLine className="text-muted size-4" />
            <Label>上传文件</Label>
          </ContextMenu.Item>
          <ContextMenu.Item textValue="上传文件夹" onAction={onUploadFolder}>
            <FolderArrowUp className="text-muted size-4" />
            <Label>上传文件夹</Label>
          </ContextMenu.Item>
          <ContextMenu.Separator />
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
  /** Live output streamed in while the command runs (replaced by the
   * final truncated stdout/stderr when it finishes). */
  liveOut: string;
  liveErr: string;
}

/** Stop accumulating live output beyond this — the final result is
 * truncated anyway, and a 1MB `cat` shouldn't bloat the DOM. */
const LIVE_OUT_CAP = 8000;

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
        <>
          {entry.liveOut ? (
            <pre className="text-foreground mt-1 whitespace-pre-wrap break-all">{entry.liveOut}</pre>
          ) : null}
          {entry.liveErr ? (
            <pre className="text-danger mt-1 whitespace-pre-wrap break-all">{entry.liveErr}</pre>
          ) : null}
          {!entry.liveOut && !entry.liveErr ? (
            <div className="text-muted">运行中…</div>
          ) : null}
        </>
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
  const inputRef = useRef<HTMLInputElement>(null);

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

  // Land ready to type when the panel opens / remounts.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    if (running || !draft.trim()) return;
    onRun(draft);
    setDraft("");
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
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
            <p>持久 shell 会话，cd / 环境变量跨命令保留，超时 20 秒。</p>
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
            ref={inputRef}
            // Note: NOT disabled while running — disabling drops the browser
            // focus and the user had to re-click for the next command.
            // Double-submit is guarded in submit()/runCommand instead, so the
            // user can type the next command while the current one runs.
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

/** Render cap per sheet — more rows would strain the DOM. */
const SHEET_MAX_ROWS = 2000;

/** Excel-style column letters from a 0-based index (0→A, 25→Z, 26→AA). */
function columnLabel(index: number): string {
  let s = "";
  let n = index;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/**
 * Spreadsheet preview (xlsx/xls/csv): fetches the ORIGINAL file and parses
 * it in the browser (SheetJS) — the user sees the actual workbook (sheets,
 * cells, formatted values) with no server-side conversion.
 */
function SheetPreview({name, nonce, path}: {name: string; nonce: number; path: string}) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [message, setMessage] = useState("");
  const [sheets, setSheets] = useState<{name: string; rows: string[][]; total: number}[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    setMessage("");
    (async () => {
      try {
        const res = await fetch(workspaceApi.previewUrl(path, {raw: true}), {cache: "no-store"});
        if (!res.ok) {
          if (cancelled) return;
          const data = (await res.json().catch(() => null)) as {error?: string} | null;
          setMessage(data?.error ?? `加载失败 (${res.status})`);
          setState("error");
          return;
        }
        const wb = XLSX.read(await res.arrayBuffer(), {type: "array"});
        if (cancelled) return;
        // raw:false → Excel-formatted cell text (numbers/dates as displayed).
        const parsed = wb.SheetNames.map((sn) => {
          const rows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[sn], {header: 1, defval: ""});
          return {name: sn, rows: rows.slice(0, SHEET_MAX_ROWS), total: rows.length};
        });
        setSheets(parsed);
        setActive(0);
        setState("ready");
      } catch (e) {
        if (cancelled) return;
        setMessage(e instanceof Error ? e.message : "解析失败");
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, nonce]);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{message}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  if (state === "loading") {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">正在解析表格…</div>
    );
  }
  if (sheets.length === 0) {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">（空工作簿）</div>
    );
  }
  const sheet = sheets[active];
  const colCount = Math.max(1, ...sheet.rows.map((r) => r.length));
  const truncated = sheet.total > SHEET_MAX_ROWS;
  return (
    <div className="border-border bg-background flex h-full min-h-80 flex-col overflow-hidden rounded-md border">
      {sheets.length > 1 ? (
        <div className="border-border flex shrink-0 items-end gap-1 overflow-x-auto border-b px-2 pt-1">
          {sheets.map((s, i) => (
            <button
              key={s.name}
              type="button"
              title={s.name}
              onClick={() => setActive(i)}
              className={
                // nowrap + shrink-0 + truncate: long (Chinese) names must not
                // wrap into vertical strips or compress in the narrow panel —
                // the bar scrolls horizontally instead; the tooltip carries
                // the full name.
                i === active
                  ? "border-foreground text-foreground max-w-48 shrink-0 truncate border-b-2 rounded-t-md border px-3 py-1.5 text-xs font-medium"
                  : "text-muted hover:text-foreground max-w-48 shrink-0 truncate border-b-2 border-transparent rounded-t-md px-3 py-1.5 text-xs"
              }
            >
              {s.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="text-muted sticky top-0 z-10 bg-muted">
            <tr>
              <th className="border-border w-12 select-none border px-2 py-1 text-right font-normal">#</th>
              {Array.from({length: colCount}, (_, ci) => (
                <th key={ci} className="border-border min-w-24 select-none border px-2 py-1 text-left font-normal">
                  {columnLabel(ci)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, ri) => (
              <tr key={ri} className="hover:bg-muted/40">
                <td className="text-muted border-border select-none border px-2 py-1 text-right">{ri + 1}</td>
                {Array.from({length: colCount}, (_, ci) => (
                  <td
                    key={ci}
                    title={row[ci] ?? ""}
                    className="border-border max-w-96 truncate whitespace-nowrap border px-2 py-1"
                  >
                    {row[ci] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {truncated ? (
        <div className="text-muted border-border shrink-0 border-t px-3 py-1 text-xs">
          仅显示前 {SHEET_MAX_ROWS} 行（共 {sheet.total} 行），完整内容请下载查看
        </div>
      ) : null}
    </div>
  );
}

/** Render cap per PDF — more pages would strain the tab while rasterizing. */
const PDF_MAX_PAGES = 100;

/** One PDF page rasterized to a canvas at the container's width. */
function PdfPage({
  pdf,
  pageNum,
  width,
}: {
  pdf: pdfjsLib.PDFDocumentProxy;
  pageNum: number;
  width: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [dims, setDims] = useState<{w: number; h: number} | null>(null);
  const [status, setStatus] = useState<"rendering" | "done" | "error">("rendering");

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    setStatus("rendering");
    (async () => {
      try {
        const page = await pdf.getPage(pageNum);
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const base = page.getViewport({scale: 1});
        const viewport = page.getViewport({scale: width / base.width});
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        setDims({w: canvas.width, h: canvas.height});
        const ctx = canvas.getContext("2d");
        if (!ctx || cancelled) return;
        renderTask = page.render({canvas, canvasContext: ctx, viewport});
        await renderTask.promise;
        if (!cancelled) setStatus("done");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdf, pageNum, width]);

  // The canvas must stay mounted for the whole lifetime of the effect —
  // unmounting it on "rendering" would leave the ref null and the effect
  // could never start (deadlock on the placeholder). The status badge is
  // an overlay instead.
  return (
    <div className="bg-muted/60 relative mb-3 flex items-start justify-center rounded-md">
      <canvas
        ref={canvasRef}
        style={dims ? {width: dims.w, height: dims.h} : {width: "100%", height: 256}}
        className="block rounded-md bg-white shadow-sm"
      />
      {status !== "done" ? (
        <div className="bg-white/80 text-muted absolute inset-0 flex items-center justify-center rounded-md text-xs">
          {status === "error" ? "该页渲染失败" : "渲染中…"}
        </div>
      ) : null}
    </div>
  );
}

/**
 * PDF preview rendered by pdf.js (pages rasterized to canvases). Browsers
 * without an inline PDF plugin (or with "always download PDFs" enabled)
 * would just pop a download dialog for a plain <iframe>, so we render
 * client-side. `url` may be a real .pdf or a LibreOffice-converted PDF.
 */
function PdfPreview({name, nonce, url}: {name: string; nonce: number; url: string}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [pdf, setPdf] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [error, setError] = useState("");

  // Track the container width so pages scale to fit the (resizable) panel.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [nonce]);

  useEffect(() => {
    let cancelled = false;
    let doc: pdfjsLib.PDFDocumentProxy | null = null;
    setPdf(null);
    setNumPages(0);
    setError("");
    fetch(url, {cache: "no-store"})
      .then(async (res) => {
        if (!res.ok) throw new Error(`PDF 加载失败 (${res.status})`);
        const data = await res.arrayBuffer();
        if (data.byteLength === 0)
          throw new Error("未获取到 PDF 内容（响应为空），请点击「下载」查看");
        return data;
      })
      .then((data) => pdfjsLib.getDocument({data}).promise)
      .then((loaded) => {
        if (cancelled) {
          loaded.cleanup();
          return;
        }
        doc = loaded;
        setPdf(loaded);
        setNumPages(loaded.numPages);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "PDF 解析失败");
      });
    return () => {
      cancelled = true;
      doc?.cleanup();
    };
  }, [url, nonce]);

  if (error) {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{error}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div ref={wrapRef} className="h-full min-h-80 w-full overflow-hidden">
      {!pdf && !error && (
        <div className="text-muted flex h-full items-center justify-center text-sm">PDF 加载中…</div>
      )}
      {pdf && width > 0 && (
        <div className="h-full overflow-y-auto px-1 py-1">
          {Array.from({length: Math.min(numPages, PDF_MAX_PAGES)}, (_, i) => (
            <PdfPage key={i} pdf={pdf} pageNum={i + 1} width={width - 12} />
          ))}
          {numPages > PDF_MAX_PAGES ? (
            <div className="text-muted py-2 text-center text-xs">
              仅渲染前 {PDF_MAX_PAGES} 页（共 {numPages} 页），完整内容请下载查看
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * .docx preview: the ORIGINAL file is parsed in the browser (mammoth →
 * HTML) — no server-side conversion, no PDF. Text, headings, lists, tables
 * and images render directly (rich formatting like fonts/margins is
 * simplified by design).
 */
function DocxPreview({name, nonce, path}: {name: string; nonce: number; path: string}) {
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [html, setHtml] = useState("");

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    setHtml("");
    fetch(workspaceApi.previewUrl(path, {raw: true}), {cache: "no-store"})
      .then(async (res) => {
        if (!res.ok) throw new Error(`文件加载失败 (${res.status})`);
        const buf = await res.arrayBuffer();
        const result = await docxToHtml(buf);
        if (cancelled) return;
        setHtml(result.value);
        setState("ok");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [path, nonce]);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>Word 文档解析失败，文件可能已损坏</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  if (state === "loading") {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">正在解析文档…</div>
    );
  }
  return (
    <div
      key={`${path}#${nonce}`}
      className="docx-preview bg-white min-h-80 rounded-md px-6 py-5 shadow-sm"
      dangerouslySetInnerHTML={{__html: html}}
    />
  );
}

/**
 * Office preview for the formats the browser can't parse natively
 * (.doc/.ppt/.pptx/.odt/.odp): the server converts to PDF on first request
 * (a few seconds), so warm the conversion with a HEAD request and show
 * progress; the PDF then renders via pdf.js. Spreadsheets use SheetPreview,
 * .docx uses DocxPreview — neither is converted.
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
      {state === "ready" && <PdfPreview name={name} nonce={nonce} url={url} />}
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
  const isSheet = isSheetFile(fileName); // xlsx/xls/csv — in-browser, no conversion
  const isDocx = isDocxFile(fileName); // docx — parsed in-browser, no conversion
  const isOffice = isOfficeFile(fileName) && !isSheet && !isDocx; // .doc/.pptx/… → LibreOffice PDF
  // JSON fetch is still used for the size; unknown (0) counts as "small enough".
  const binaryTooLarge = isImage
    ? (current?.size ?? 0) > IMAGE_PREVIEW_MAX
    : isPdf
      ? (current?.size ?? 0) > PDF_PREVIEW_MAX
      : isOffice || isSheet || isDocx
        ? (current?.size ?? 0) > OFFICE_PREVIEW_MAX
        : false;

  return (
    <div ref={boxRef} className="ws-preview-box flex h-full min-h-0 flex-col">
      {path == null ? (
        <div className="text-muted flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center text-sm">
          <span>还没有选择文件</span>
          <span className="text-xs">在「目录」标签中双击文件即可预览</span>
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
            {isImage || isPdf || isOffice || isSheet || isDocx ? (
              binaryTooLarge ? (
                <div className="text-muted flex h-32 items-center justify-center px-4 text-center text-sm">
                  {isImage
                    ? "图片过大（超过 20MB），暂不在线预览，可下载后查看"
                    : isPdf
                      ? "PDF 过大（超过 100MB），暂不在线预览，可下载后查看"
                      : "文件过大（超过 50MB），暂不在线预览，可下载后查看"}
                </div>
              ) : isImage ? (
                <ImagePreview name={fileName} nonce={nonce} url={workspaceApi.previewUrl(path)} />
              ) : isSheet ? (
                <SheetPreview name={fileName} nonce={nonce} path={path} />
              ) : isDocx ? (
                <DocxPreview name={fileName} nonce={nonce} path={path} />
              ) : isOffice ? (
                <OfficePreview name={fileName} nonce={nonce} path={path} />
              ) : (
                <PdfPreview name={fileName} nonce={nonce} url={workspaceApi.previewUrl(path)} />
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
