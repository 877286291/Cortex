"use client";

import {Terminal} from "@gravity-ui/icons";
import {Button, Tooltip} from "@heroui/react";
import {
  memo,
  useEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

export interface TermEntry {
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
export const LIVE_OUT_CAP = 8000;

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

export function WorkspaceTerminal({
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
