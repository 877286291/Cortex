"use client";

import {
  ArrowRotateRight,
  ArrowUpFromLine,
  ChevronsCollapseUpRight,
  ChevronsExpandUpRight,
  Folder,
  FolderArrowUp,
  FolderOpen,
  FolderTree,
  Terminal,
  FileText,
  House,
  TrashBin,
  Xmark,
} from "@gravity-ui/icons";
import {AlertDialog, Button, Tabs, Tooltip} from "@heroui/react";
import {FileTree, useAppLayout} from "@heroui-pro/react";
import {usePathname} from "next/navigation";
import {Collection} from "react-aria-components/Collection";
import {DropIndicator, useDragAndDrop} from "react-aria-components";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import type {Key} from "react";

import {WORKSPACE_REF_MIME, workspaceApi} from "../../lib/api";

import {CreateNameDialog} from "./create-name-dialog";
import {FileIcon} from "./file-icon";
import {entryToFiles, HOME_DIR_ID, mapMoveError, parentKeyOf, POLL_INTERVAL_MS, type FsEntry} from "./helpers";
import {PreviewPanel} from "./preview-panel";
import type {WsNode} from "./types";
import {TreeContextMenu} from "./tree-context-menu";
import type {WorkspaceState} from "./use-workspace";
import {WorkspaceTerminal} from "./workspace-terminal";

/**
 * Right-hand workspace panel, split into tabs:
 * 目录 (directory tree) · 终端 (one-shot shell) · 预览 (file preview,
 * fullscreen-able). The agent's TODO checklist lives in the TaskPanel
 * docked above the composer (see task-panel.tsx), not here.
 */
export function WorkspaceTreePanel({ws}: {ws: WorkspaceState}) {
  const pathname = usePathname();
  const layout = useAppLayout();
  const isAsideOpen = layout?.isAsideOpen ?? true;
  // Destructure stable (useCallback) refs so effect deps don't track the
  // whole ws object (recreated every render).
  const {
    scope,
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

  // Clicking a directory row (outside its drag handle and chevron)
  // expands/collapses it, like an OS file explorer — except the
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
      if (target.closest('[data-slot="file-tree-drag-handle"]')) return;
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
        if (id === HOME_DIR_ID) continue;
        if (id === targetParent || targetParent.startsWith(id + "/")) {
          errors.push(`「${nameOf(id)}」不能移动到自身或其子目录`);
          continue;
        }
        const name = nameOf(id);
        const to = relTarget ? `${relTarget}/${name}` : name;
        if (to === id) continue; // dropped back onto its own location
        try {
          await workspaceApi.moveFile(id, to, scope);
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
    [byId, closePreview, flashDndNotice, load, previewPath, scope],
  );

  // Counts for the delete confirmation (single item keeps the classic text).
  const deleteItems = ws.pendingDelete;
  const deleteDirCount = deleteItems ? deleteItems.filter((it) => it.isDir).length : 0;
  const deleteFileCount = deleteItems ? deleteItems.length - deleteDirCount : 0;

  const {dragAndDropHooks} = useDragAndDrop({
    // The custom MIME marks this as a workspace-path drag so the chat composer
    // can accept it (drop = @-reference) without colliding with plain-text drags.
    getItems: (keys) =>
      [...keys].filter((k) => k !== HOME_DIR_ID).map((k) => ({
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
    <div className="cortex-workspace @container/workspace bg-background flex h-full w-full flex-col">
      <div className="border-border bg-background sticky top-0 z-10 flex items-center border-b p-2 @[18rem]/workspace:gap-2 @[18rem]/workspace:px-3">
        <FolderTree className="hidden size-5 text-[var(--cortex-ink)] @[18rem]/workspace:block" />
        <span className="text-foreground shrink-0 text-sm font-semibold">工作区</span>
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
        {layout && (
          <Button
            aria-label="关闭工作区"
            className="lg:hidden"
            isIconOnly
            variant="ghost"
            onPress={() => layout.setAsideOpen(false)}
          >
            <Xmark className="size-4" />
          </Button>
        )}
      </div>

      <Tabs
        className="flex min-h-0 flex-1 flex-col"
        onSelectionChange={(key) => ws.setTab(String(key))}
        selectedKey={ws.tab}
      >
        <Tabs.List className="w-auto min-w-0 shrink-0 self-stretch">
          {/* The preview tab only exists while a file is open. */}
          {ws.previewPath != null && <Tabs.Tab id="preview" className="gap-1.5 px-2"><FileText aria-hidden className="hidden size-3.5 @[18rem]/workspace:block" />预览</Tabs.Tab>}
          <Tabs.Tab id="dirs" className="gap-1.5 px-2"><Folder aria-hidden className="hidden size-3.5 @[18rem]/workspace:block" />目录</Tabs.Tab>
          <Tabs.Tab id="term" className="gap-1.5 px-2"><Terminal aria-hidden className="hidden size-3.5 @[18rem]/workspace:block" />终端</Tabs.Tab>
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
                    className={item.id === HOME_DIR_ID ? "[&_.file-tree__drag-handle]:invisible" : undefined}
                    icon={
                      item.id === HOME_DIR_ID ? (
                        <House className="text-[var(--cortex-ink)] size-4" />
                      ) : isDir ? (
                        ({isExpanded}) =>
                          isExpanded ? (
                            <FolderOpen className="text-[var(--cortex-ink)] size-4" />
                          ) : (
                            <Folder className="text-[var(--cortex-ink)] size-4" />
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
            window.open(workspaceApi.downloadUrl(menuNode.id, scope), "_blank", "noopener");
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
