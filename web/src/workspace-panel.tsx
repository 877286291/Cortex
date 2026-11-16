import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Folder,
  FolderOpen,
  FileText,
  TerminalSquare,
  RefreshCw,
  ChevronRight,
  ChevronDown,
  X,
  Loader2,
  Eraser,
  Home,
  Maximize2,
  Minimize2,
} from 'lucide-react';

/**
 * 右侧工作区（对照 WorkBuddy 右栏）：
 *
 *  - `WorkspaceRail`：窄的竖排操作栏（常驻，可隐藏），
 *      打开浏览器 / 查看工作空间 / 终端 / 查看变更 / 产物(n)
 *  - `WorkspaceView`：点操作项后按需弹出的宽面板，
 *      「工作空间」→ 家目录目录树 + 文件预览（GET /workspace/me/tree|file）
 *      「终端」→ 普通用户(wsuser)逐行命令执行（POST /workspace/me/exec）
 *
 * 全部走同源的 /workspace/me/* + 会话 cookie，天然只作用于登录用户自己的工作空间。
 */

interface WSNode {
  name: string;
  type: 'dir' | 'file';
  size?: number;
  expanded?: boolean;
  children?: WSNode[];
}

interface FilePreview {
  path: string;
  size: number;
  content?: string;
  notice?: string;
}

interface ExecRes {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

function formatSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/* ── 工作区：浏览器式标签栏（工作空间 / 终端 / 打开的文件）───────── */

function tabCls(active: boolean) {
  return `relative flex items-center gap-1.5 h-8 pl-3 pr-2 text-[13px] select-none shrink-0 ${
    active
      ? 'text-black font-medium'
      : 'text-black/60 hover:text-black/90 hover:bg-black/[0.04]'
  }`;
}

/** 激活标签与下方白色内容区相连的顶部贴边 */
function tabTop(active: boolean) {
  return (
    <span
      className={`pointer-events-none absolute -top-px left-0 right-0 h-[3px] rounded-t ${
        active ? 'bg-white' : 'bg-transparent'
      }`}
    />
  );
}

export function WorkspaceTabs({
  width = 420,
  activeView,
  activeFile,
  fileTabs,
  onSelectView,
  onSelectFile,
  onCloseFile,
  onClose,
  fullscreen,
  onToggleFullscreen,
}: {
  width?: number;
  activeView: 'workspace' | 'terminal';
  activeFile: string | null;
  fileTabs: string[];
  onSelectView: (v: 'workspace' | 'terminal') => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onClose: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
}) {
  const mainTab = (v: 'workspace' | 'terminal', icon: ReactNode, label: string) => (
    <button
      key={v}
      onClick={() => onSelectView(v)}
      title={label}
      className={tabCls(activeFile === null && activeView === v)}
    >
      {tabTop(activeFile === null && activeView === v)}
      {icon}
      <span>{label}</span>
    </button>
  );

  return (
    <aside
      className={
        fullscreen
          ? 'fixed inset-0 z-[100] bg-white flex flex-col min-h-0'
          : 'shrink-0 border-l border-[#e6e6e6] bg-white flex flex-col min-h-0'
      }
      style={fullscreen ? undefined : { width }}
    >
      {/* 标签栏：灰底 + 横向 tab（可横向滚动）+ 收起按钮 */}
      <div className="h-9 shrink-0 bg-[#f2f2f2] border-b border-[#e6e6e6] flex items-end px-1.5 gap-0.5 overflow-x-auto">
        {mainTab('workspace', <FolderOpen className="w-4 h-4 text-black/50 shrink-0" />, '工作空间')}
        {mainTab('terminal', <TerminalSquare className="w-4 h-4 text-black/50 shrink-0" />, '终端')}

        {/* 打开的文件：每个文件一个标签，可单独关闭 */}
        {fileTabs.map((p) => {
          const active = activeFile === p;
          return (
            <div key={p} className={tabCls(active)} onClick={() => onSelectFile(p)} title={p}>
              {tabTop(active)}
              <FileText className="w-4 h-4 text-black/50 shrink-0" />
              <span className="truncate max-w-[120px]">{p.split('/').pop()}</span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseFile(p);
                }}
                title="关闭标签"
                className="ml-0.5 h-4 w-4 rounded hover:bg-black/10 flex items-center justify-center text-black/45 shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}

        {/* 右侧：全屏 + 收起（按钮固定，不随标签横向滚动） */}
        <div className="ml-auto flex items-center gap-0.5 shrink-0">
          <button
            onClick={onToggleFullscreen}
            title={fullscreen ? '退出全屏' : '进入全屏'}
            className="mb-1 h-6 w-6 shrink-0 rounded hover:bg-black/[0.06] flex items-center justify-center text-black/50"
          >
            {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={onClose}
            title="收起工作区"
            className="mb-1 h-6 w-6 shrink-0 rounded hover:bg-black/[0.06] flex items-center justify-center text-black/50"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 内容区：工作空间 / 终端常驻挂载（切 tab 不丢状态）；文件按当前标签挂载 */}
      <div className="flex-1 min-h-0 relative bg-white">
        <div
          className={
            activeFile === null && activeView === 'workspace'
              ? 'absolute inset-0 flex flex-col'
              : 'hidden'
          }
        >
          <FileTreeTab onOpenFile={onSelectFile} activePath={activeFile} />
        </div>
        <div
          className={
            activeFile === null && activeView === 'terminal'
              ? 'absolute inset-0 flex flex-col'
              : 'hidden'
          }
        >
          <TerminalTab />
        </div>
        {activeFile && (
          <div className="absolute inset-0 flex flex-col">
            <FileContentTab key={activeFile} path={activeFile} />
          </div>
        )}
      </div>
    </aside>
  );
}

/* ── 文件树（工作空间标签内容）─────────────────────────────────── */

function FileTreeTab({
  onOpenFile,
  activePath,
}: {
  onOpenFile: (path: string) => void;
  activePath: string | null;
}) {
  const [tree, setTree] = useState<WSNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/workspace/me/tree');
      const data = (await res.json()) as { tree?: WSNode[]; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setTree(data.tree ?? []);
      setExpanded((s) => {
        const n = new Set(s);
        if (n.size === 0) n.add('');
        return n;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (p: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-black/40 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" /> 加载工作区…
      </div>
    );
  }

  return (
    <>
      {/* 工具条 */}
      <div className="h-9 px-3 flex items-center gap-2 border-b border-[#f2f2f2] shrink-0">
        <span className="text-[11px] text-black/40 font-mono">家目录 ~/（点击文件在新标签页打开）</span>
        <button
          className="ml-auto h-6 w-6 rounded hover:bg-[#f2f2f2] flex items-center justify-center text-black/50"
          onClick={() => void load()}
          title="刷新"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 树：占满整列 */}
      <div className="flex-1 min-h-0 overflow-y-auto py-1.5">
        {error ? (
          <p className="px-3 text-[12px] text-[#f64041]">{error}</p>
        ) : (
          <>
            <HomeRow expanded={expanded.has('')} onToggle={() => toggle('')} />
            {expanded.has('') &&
              (tree.length === 0 ? (
                <p className="text-[12px] text-black/40" style={{ paddingLeft: 26 }}>
                  家目录为空
                </p>
              ) : (
                <TreeList
                  nodes={tree}
                  parentPath=""
                  depth={1}
                  expanded={expanded}
                  onToggle={toggle}
                  onFile={onOpenFile}
                  activePath={activePath}
                />
              ))}
          </>
        )}
      </div>
    </>
  );
}

/* ── 文件内容（每个打开的文件一个标签）──────────────────────────── */

function FileContentTab({ path }: { path: string }) {
  const [node, setNode] = useState<FilePreview | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch(`/workspace/me/file?path=${encodeURIComponent(path)}`);
        const data = (await res.json()) as FilePreview & { error?: string };
        if (!alive) return;
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        setNode(data);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : '读取失败');
      }
    })();
    return () => {
      alive = false;
    };
  }, [path]);

  if (error) {
    return (
      <div className="flex-1 flex items-center justify-center text-[13px] text-[#f64041] px-6 text-center">
        {error}
      </div>
    );
  }

  if (!node) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-black/40 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" /> 读取中…
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* 文件头部 */}
      <div className="h-9 px-3 flex items-center gap-2 border-b border-[#f2f2f2] shrink-0">
        <FileText className="w-4 h-4 text-black/40 shrink-0" />
        <span className="text-[13px] font-medium text-black/90 truncate">{path}</span>
        <span className="ml-auto text-[11px] text-black/30 font-mono shrink-0">
          {formatSize(node.size)}
        </span>
      </div>
      {node.content != null ? (
        <pre className="flex-1 min-h-0 overflow-auto p-3 text-[12px] leading-relaxed font-mono text-black/80 whitespace-pre-wrap break-words">
          {node.content}
        </pre>
      ) : (
        <div className="flex-1 flex items-center justify-center text-[13px] text-black/45 px-6 text-center">
          {node.notice ?? '无内容'}
        </div>
      )}
    </div>
  );
}

/** 家目录根行：展开/收起后显示其下条目。 */
function HomeRow({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return (
    <button
      className="w-full flex items-center gap-1 pr-2 hover:bg-[#f7f7f7] transition-colors"
      onClick={onToggle}
      title="/home/workspace（家目录）"
    >
      {expanded ? (
        <ChevronDown className="w-3 h-3 text-black/50 shrink-0" />
      ) : (
        <ChevronRight className="w-3 h-3 text-black/50 shrink-0" />
      )}
      <Home className="w-3.5 h-3.5 text-black/70 shrink-0" />
      <span className="text-[13px] font-medium text-black/90 truncate">家目录 ~/</span>
    </button>
  );
}

function TreeList({
  nodes,
  parentPath,
  depth,
  expanded,
  onToggle,
  onFile,
  activePath,
}: {
  nodes: WSNode[];
  parentPath: string;
  depth: number;
  expanded: Set<string>;
  onToggle: (p: string) => void;
  onFile: (p: string) => void;
  activePath: string | null;
}) {
  return (
    <>
      {nodes.map((n) => {
        const path = parentPath ? `${parentPath}/${n.name}` : n.name;
        const pad = 8 + depth * 12;
        if (n.type === 'dir') {
          const isOpen = expanded.has(path);
          return (
            <div key={path}>
              <button
                className="w-full flex items-center gap-1 pr-2 hover:bg-[#f7f7f7] transition-colors"
                style={{ paddingLeft: pad }}
                onClick={() => onToggle(path)}
                title={path}
              >
                {isOpen ? (
                  <ChevronDown className="w-3 h-3 text-black/40 shrink-0" />
                ) : (
                  <ChevronRight className="w-3 h-3 text-black/40 shrink-0" />
                )}
                {isOpen ? (
                  <FolderOpen className="w-3.5 h-3.5 text-black/70 shrink-0" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-black/50 shrink-0" />
                )}
                <span className="text-[13px] text-black/80 truncate">{n.name}</span>
              </button>
              {isOpen && n.children && n.children.length > 0 && (
                <TreeList
                  nodes={n.children}
                  parentPath={path}
                  depth={depth + 1}
                  expanded={expanded}
                  onToggle={onToggle}
                  onFile={onFile}
                  activePath={activePath}
                />
              )}
              {isOpen && (!n.children || n.children.length === 0) && (
                <span
                  className="block text-[12px] text-black/30"
                  style={{ paddingLeft: pad + 18 }}
                >
                  空
                </span>
              )}
            </div>
          );
        }
        // file
        const active = activePath === path;
        return (
          <button
            key={path}
            className={`w-full flex items-center gap-1.5 pr-2 transition-colors ${
              active ? 'bg-[#f2f2f2]' : 'hover:bg-[#f7f7f7]'
            }`}
            style={{ paddingLeft: pad + 12 }}
            onClick={() => onFile(path)}
            title={path}
          >
            <FileText className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-black/70' : 'text-black/40'}`} />
            <span
              className={`text-[13px] truncate ${active ? 'text-black font-medium' : 'text-black/70'}`}
            >
              {n.name}
            </span>
            <span className="ml-auto text-[10px] text-black/30 font-mono shrink-0">
              {formatSize(n.size)}
            </span>
          </button>
        );
      })}
    </>
  );
}

/* ── 终端 ───────────────────────────────────────────────────────── */

interface TermLine {
  kind: 'cmd' | 'out' | 'err' | 'info' | 'sys';
  text: string;
}

function TerminalTab() {
  const [lines, setLines] = useState<TermLine[]>([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 新输出自动滚到底
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, running]);

  const prompt = 'wsuser@workspace:~$';

  const run = useCallback(
    async (raw: string) => {
      const cmd = raw.trim();
      if (!cmd || running) return;
      setLines((l) => [...l, { kind: 'cmd', text: cmd }]);
      setCmdHistory((h) => [cmd, ...h].slice(0, 50));
      setHistIdx(-1);
      setRunning(true);
      try {
        const res = await fetch('/workspace/me/exec', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: cmd }),
        });
        const data = (await res.json()) as ExecRes & { error?: string };
        const out: TermLine[] = [];
        if (!res.ok) {
          out.push({ kind: 'err', text: data.error || `HTTP ${res.status}` });
        } else {
          if (data.stdout) out.push({ kind: 'out', text: data.stdout.replace(/\n$/, '') });
          if (data.stderr) out.push({ kind: 'err', text: data.stderr.replace(/\n$/, '') });
          if (!data.stdout && !data.stderr && data.exitCode !== 0) {
            out.push({ kind: 'err', text: `（无输出，退出码 ${data.exitCode}）` });
          }
          if (data.timedOut) out.push({ kind: 'sys', text: `命令超时（${data.durationMs}ms）` });
        }
        setLines((l) => [...l, ...out]);
      } catch (e) {
        setLines((l) => [
          ...l,
          { kind: 'err', text: e instanceof Error ? e.message : '执行失败' },
        ]);
      } finally {
        setRunning(false);
      }
    },
    [running],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void run(input);
      setInput('');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (cmdHistory.length === 0) return;
      const idx = histIdx === -1 ? 0 : Math.min(histIdx + 1, cmdHistory.length - 1);
      setHistIdx(idx);
      setInput(cmdHistory[idx] ?? '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histIdx === -1) return;
      const idx = histIdx - 1;
      if (idx < 0) {
        setHistIdx(-1);
        setInput('');
      } else {
        setHistIdx(idx);
        setInput(cmdHistory[idx] ?? '');
      }
    }
  };

  const clear = () => setLines([]);

  const lineColor = (k: TermLine['kind']) =>
    k === 'cmd'
      ? 'text-black/90'
      : k === 'err'
        ? 'text-red-600'
        : k === 'sys'
          ? 'text-amber-700'
          : k === 'info'
            ? 'text-sky-700'
            : 'text-black';

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white">
      {/* 终端工具条 */}
      <div className="h-9 px-3 flex items-center gap-2 border-b border-[#f2f2f2] shrink-0">
        <span className="text-[11px] text-black/40 font-mono">bash · 普通用户（wsuser）· 家目录</span>
        <button
          className="ml-auto h-6 px-2 rounded hover:bg-[#f2f2f2] flex items-center gap-1 text-[12px] text-black/60"
          onClick={clear}
          title="清空"
          disabled={running}
        >
          <Eraser className="w-3.5 h-3.5" /> 清空
        </button>
      </div>

      {/* 输出区 */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto px-3 py-2 font-mono text-[12.5px] leading-relaxed select-text"
        onClick={() => inputRef.current?.focus()}
      >
        {lines.length === 0 && !running && (
          <div className="text-black/55 space-y-1">
            <p>— 工作区终端（普通用户 wsuser）—</p>
            <p>
              在下方输入命令，在容器内执行（如 <span className="text-black/80">ls -la</span>、
              <span className="text-black/80">pwd</span>、
              <span className="text-black/80">python3 --version</span>）。
            </p>
            <p className="text-black/45">权限：仅家目录可读写，无 root 权限；每条命令独立运行，不保留 cd / 变量。</p>
          </div>
        )}
        {lines.map((l, i) =>
          l.kind === 'cmd' ? (
            <div key={i} className="whitespace-pre-wrap break-words">
              <span className="text-black/45">{prompt}</span>{' '}
              <span className="text-black">{l.text}</span>
            </div>
          ) : (
            <div
              key={i}
              className={`whitespace-pre-wrap break-words ${lineColor(l.kind)}`}
            >
              {l.text || (l.kind === 'out' ? ' ' : '')}
            </div>
          ),
        )}
        {running && (
          <div className="flex items-center gap-2 text-black/45">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> 执行中…
          </div>
        )}
      </div>

      {/* 输入行 */}
      <div className="px-3 pb-3 pt-1 flex items-end gap-2 border-t border-[#f2f2f2] shrink-0">
        <span className="text-black/45 font-mono text-[12.5px] leading-6 pb-1.5 select-none">
          {prompt}
        </span>
        <textarea
          ref={inputRef}
          rows={1}
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            // 粘贴多行时只取第一行，避免误发
            const t = e.clipboardData.getData('text');
            if (t.includes('\n')) {
              e.preventDefault();
              setInput((v) => v + t.split('\n')[0]);
            }
          }}
          placeholder="输入命令，回车执行"
          className="flex-1 resize-none bg-transparent font-mono text-[12.5px] leading-6 text-black placeholder:text-black/30 outline-none border-0 py-1.5"
          spellCheck={false}
        />
        <button
          className="h-7 px-2.5 rounded-md bg-black hover:bg-black/80 text-white text-[12px] font-medium transition-colors disabled:opacity-40"
          onClick={() => {
            void run(input);
            setInput('');
          }}
          disabled={running || !input.trim()}
        >
          运行
        </button>
      </div>
    </div>
  );
}
