"use client";

import {
  ArrowsExpand,
  ArrowRotateRight,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Terminal,
} from "@gravity-ui/icons";
import {Button, Tabs, Tooltip} from "@heroui/react";
import {FileTree, useAppLayout} from "@heroui-pro/react";
import {Markdown} from "@heroui-pro/react/markdown";
import {usePathname} from "next/navigation";
import {Collection} from "react-aria-components/Collection";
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

/** Workspace tree node extended with a stable RAC key (its relative path). */
interface WsNode {
  id: string;
  name: string;
  type: "dir" | "file";
  size?: number;
  expanded?: boolean;
  children?: WsNode[];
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

/** Directories the server asked to start expanded (top levels). */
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
  const [tab, setTab] = useState("dirs");
  const [tree, setTree] = useState<WsNode[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Directories expanded on first load (server hint); RAC keeps state after. */
  const [defaultExpandedKeys, setDefaultExpandedKeys] = useState<string[]>([]);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  /** Pathname of the chat whose file is open (paths are workspace-scoped). */
  const [previewChat, setPreviewChat] = useState<string | null>(null);
  /** Bumped on manual refresh so the open preview refetches. */
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const [termEntries, setTermEntries] = useState<TermEntry[]>([]);
  const [termRunning, setTermRunning] = useState(false);
  const requestId = useRef(0);
  const hadData = useRef(false);
  const termHistory = useRef<string[]>([]);
  const termHistIdx = useRef(-1);
  const termSeq = useRef(0);

  const load = useCallback(async (silent = false) => {
    const id = ++requestId.current;
    try {
      const nodes = toWsNodes(await workspaceApi.tree());
      if (id !== requestId.current) return;
      if (!hadData.current) {
        hadData.current = true;
        setDefaultExpandedKeys(collectDefaultExpanded(nodes));
      }
      setTree(nodes);
      setError(null);
    } catch (e) {
      if (id !== requestId.current) return;
      if (!silent) setError(e instanceof Error ? e.message : "获取目录失败");
    }
  }, []);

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

  return {
    tab,
    setTab,
    tree,
    error,
    refreshing,
    defaultExpandedKeys,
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
  };
}

export type WorkspaceState = ReturnType<typeof useWorkspace>;

/**
 * Right-hand workspace panel, split into three tabs:
 * 目录 (directory tree) · 终端 (one-shot shell) · 预览 (file preview, fullscreen-able).
 */
export function WorkspaceTreePanel({ws}: {ws: WorkspaceState}) {
  const pathname = usePathname();
  const isAsideOpen = useAppLayout()?.isAsideOpen ?? true;
  // Destructure stable (useCallback) refs so effect deps don't track the
  // whole ws object (recreated every render).
  const {load, openPreview, closePreview, previewPath, previewChat} = ws;

  // Initial load + reload when the active chat (workspace) changes.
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

  const handleSelectionChange = useCallback(
    (keys: Key | Set<Key>) => {
      const key = keys instanceof Set ? keys.values().next().value : keys;
      if (!key || key === "none") return;
      const node = byId.get(String(key));
      if (node?.type === "file") openPreview(node.id, pathname ?? "/new");
    },
    [byId, openPreview, pathname],
  );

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
          <Tabs.Tab id="preview">预览</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel className="min-h-0 flex-1 overflow-y-auto" id="dirs">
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
            <FileTree
              aria-label="工作区目录"
              defaultExpandedKeys={ws.defaultExpandedKeys}
              items={ws.tree}
              onSelectionChange={handleSelectionChange}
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
                      isDir
                        ? ({isExpanded}) =>
                            isExpanded ? (
                              <FolderOpen className="text-accent size-4" />
                            ) : (
                              <Folder className="text-accent size-4" />
                            )
                        : <FileIcon name={item.name} />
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

        <Tabs.Panel className="min-h-0 flex-1" id="preview">
          <PreviewPanel nonce={ws.previewNonce} path={ws.previewPath} result={ws.previewResult} />
        </Tabs.Panel>
      </Tabs>
    </div>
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
                size="sm"
                variant="secondary"
                onPress={() => window.open(workspaceApi.downloadUrl(path), "_blank", "noopener")}
              >
                下载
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
                <ArrowsExpand className="size-4" />
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">
                  {isFullscreen ? "退出全屏（Esc）" : "全屏显示"}
                </span>
              </Tooltip.Content>
            </Tooltip>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {loading ? (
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
