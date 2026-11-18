import { useCallback, useEffect, useRef, useState } from 'react';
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
  FilePlus2,
  FolderPlus,
  Pencil,
  Download,
  Share2,
} from 'lucide-react';
import { ChatMarkdown } from '@/chat-message-view';

/**
 * 右侧工作区（Stitch「Cortex Modern Tech」设计稿第 2/3 屏）：
 *
 *  - 顶部 tab 组：工作空间 / 终端 / 打开的文件标签（可单独关闭）+ 右侧全屏/收起
 *  - 「工作空间」→ 面包屑(~/) + 文件操作条 + 家目录目录树
 *  - 「终端」→ 深色终端（普通用户 wsuser）逐行命令执行（POST /workspace/me/exec）
 *  - 文件标签 → 元信息条（大小 + 编辑/下载/分享 TODO）+ 内容（md 渲染 / 代码）
 *  - 底部状态条：容器挂载状态 · wsuser:rw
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

/* ── 工作区：tab 组（工作空间 / 终端 / 打开的文件）───────── */

function tabCls(active: boolean) {
  return `inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium select-none shrink-0 transition-colors ${
    active
      ? 'text-primary bg-primary-soft'
      : 'text-ink-soft hover:text-ink hover:bg-surface-3'
  }`;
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
  const mainTab = (v: 'workspace' | 'terminal', icon: React.ReactNode, label: string) => (
    <button
      key={v}
      onClick={() => onSelectView(v)}
      title={label}
      className={tabCls(activeFile === null && activeView === v)}
    >
      {icon}
      <span>{label}</span>
    </button>
  );

  const fileTab = (p: string) => {
    const active = activeFile === p;
    return (
      <div
        key={p}
        onClick={() => onSelectFile(p)}
        title={p}
        className={`inline-flex items-center gap-1.5 h-8 pl-3 pr-1.5 rounded-lg text-[13px] font-medium select-none shrink-0 cursor-pointer transition-colors ${
          active ? 'text-primary bg-primary-soft' : 'text-ink-soft hover:text-ink hover:bg-surface-3'
        }`}
      >
        <FileText className={`w-4 h-4 shrink-0 ${active ? 'text-primary' : 'text-ink-faint'}`} />
        <span className="truncate max-w-[130px]">{p.split('/').pop()}</span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onCloseFile(p);
          }}
          title="关闭文件"
          className="h-5 w-5 rounded-full flex items-center justify-center hover:bg-primary/15 text-ink-soft shrink-0 transition-colors"
        >
          <X className="w-3 h-3" />
        </button>
      </div>
    );
  };

  return (
    <aside
      className={
        fullscreen
          ? 'fixed inset-0 z-[100] bg-surface-2 flex flex-col min-h-0'
          : 'shrink-0 border-l border-line-soft bg-surface-2 flex flex-col min-h-0'
      }
      style={fullscreen ? undefined : { width }}
    >
      {/* tab 组：surface 底 + 圆角 pill tab（可横向滚动）+ 右侧全屏/收起 */}
      <div className="h-12 shrink-0 bg-surface border-b border-line-soft flex items-center px-3.5 gap-1 overflow-x-auto">
        {mainTab('workspace', <FolderOpen className="w-4 h-4 shrink-0" />, '工作空间')}
        {mainTab('terminal', <TerminalSquare className="w-4 h-4 shrink-0" />, '终端')}
        {fileTabs.map(fileTab)}

        {/* 右侧：全屏 + 收起（固定，不随 tab 滚动） */}
        <div className="ml-auto flex items-center gap-1 shrink-0 pl-1">
          <button
            onClick={onToggleFullscreen}
            title={fullscreen ? '退出全屏' : '进入全屏'}
            className="h-7 w-7 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors"
          >
            {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
          <button
            onClick={onClose}
            title="收起工作区"
            className="h-7 w-7 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 内容区：工作空间 / 终端常驻挂载（切 tab 不丢状态）；文件按当前标签挂载 */}
      <div className="flex-1 min-h-0 relative bg-surface">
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

      {/* 底部状态条（设计稿：容器挂载状态 + 权限） */}
      <div className="h-8 shrink-0 border-t border-line-soft bg-surface px-3.5 flex items-center justify-between text-[11px] font-mono text-ink-soft">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-1.5 h-1.5 rounded-full bg-ok shrink-0" />
          <span className="truncate">容器挂载正常 (~/)</span>
        </div>
        <span className="shrink-0">wsuser:rw</span>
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
  const [busy, setBusy] = useState(false);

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
      <div className="flex-1 flex items-center justify-center gap-2 text-ink-soft text-sm">
        <Loader2 className="w-4 h-4 animate-spin" /> 加载工作区…
      </div>
    );
  }

  const createEntry = async (kind: 'file' | 'dir') => {
    const label = kind === 'file' ? '文件名' : '文件夹名';
    const name = window.prompt(`新建${label}（相对家目录，如 notes/todo.md）`);
    if (name == null) return;
    const path = name.trim().replace(/^\/+/, '');
    if (!path) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(kind === 'file' ? '/workspace/me/files/create' : '/workspace/me/files/dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* 面包屑 + 文件操作 */}
      <div className="h-9 px-4 flex items-center justify-between border-b border-line-soft bg-surface/60 shrink-0">
        <div className="flex items-center gap-1 font-mono text-[12px] text-ink-soft">
          <Home className="w-3.5 h-3.5" />
          <span className="text-ink">~/</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            className="h-6 w-6 rounded flex items-center justify-center text-ink-soft hover:text-ink hover:bg-surface-3 transition-colors disabled:opacity-40"
            onClick={() => void createEntry('file')}
            disabled={busy}
            title="新建文件"
          >
            <FilePlus2 className="w-3.5 h-3.5" />
          </button>
          <button
            className="h-6 w-6 rounded flex items-center justify-center text-ink-soft hover:text-ink hover:bg-surface-3 transition-colors disabled:opacity-40"
            onClick={() => void createEntry('dir')}
            disabled={busy}
            title="新建文件夹"
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </button>
          <button
            className="h-6 w-6 rounded flex items-center justify-center text-ink-soft hover:text-ink hover:bg-surface-3 transition-colors"
            onClick={() => void load()}
            title="刷新文件树"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 树：占满整列 */}
      <div className="flex-1 min-h-0 overflow-y-auto py-1.5 px-1">
        {error ? (
          <p className="px-3 text-[12px] text-err">{error}</p>
        ) : (
          <>
            <HomeRow expanded={expanded.has('')} onToggle={() => toggle('')} />
            {expanded.has('') &&
              (tree.length === 0 ? (
                <p className="text-[12px] text-ink-soft" style={{ paddingLeft: 26 }}>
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
      <div className="flex-1 flex items-center justify-center text-[13px] text-err px-6 text-center">
        {error}
      </div>
    );
  }

  if (!node) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-ink-soft text-sm">
        <Loader2 className="w-4 h-4 animate-spin" /> 读取中…
      </div>
    );
  }

  const isMarkdown = /\.md$/i.test(path);
  const todoBtn = (icon: React.ReactNode, title: string) => (
    <button
      className="h-7 w-7 rounded-lg flex items-center justify-center text-ink-faint cursor-not-allowed"
      title={title}
      disabled
    >
      {icon}
    </button>
  );

  const download = () => {
    const url = `/workspace/me/file?path=${encodeURIComponent(path)}&download=1`;
    window.open(url, '_blank', 'noopener');
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* 文件元信息条（设计稿：文件名 + 类型徽章 + 大小 + 编辑/下载/分享 TODO） */}
      <div className="px-4 py-3 border-b border-line-soft bg-surface-2/70 flex items-center justify-between shrink-0">
        <div className="flex flex-col gap-1 min-w-0">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-accent shrink-0" />
            <span className="font-mono text-[14px] font-semibold text-ink truncate">{path.split('/').pop()}</span>
            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-surface-3 text-ink-soft shrink-0">
              {isMarkdown ? 'Markdown' : 'File'}
            </span>
          </div>
          <div className="text-[11px] text-ink-soft font-mono">大小: {formatSize(node.size)}</div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {todoBtn(<Pencil className="w-4 h-4" />, '编辑（TODO(backend)）')}
          <button
            className="h-7 w-7 rounded-lg flex items-center justify-center text-ink-soft hover:text-ink hover:bg-surface-3 transition-colors"
            title="下载"
            onClick={download}
          >
            <Download className="w-4 h-4" />
          </button>
          {todoBtn(<Share2 className="w-4 h-4" />, '分享（TODO(backend)）')}
        </div>
      </div>

      {/* 内容区：md 渲染 / 代码 */}
      {node.content != null ? (
        isMarkdown ? (
          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
            <ChatMarkdown content={node.content} />
          </div>
        ) : (
          <pre className="flex-1 min-h-0 overflow-auto p-4 text-[12px] leading-relaxed font-mono text-ink whitespace-pre-wrap break-words">
            {node.content}
          </pre>
        )
      ) : (
        <div className="flex-1 flex items-center justify-center text-[13px] text-ink-soft px-6 text-center">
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
      className="w-full flex items-center gap-1 pr-2 hover:bg-surface-2 rounded-lg transition-colors"
      onClick={onToggle}
      title="/home/workspace（家目录）"
    >
      {expanded ? (
        <ChevronDown className="w-3.5 h-3.5 text-ink-soft shrink-0" />
      ) : (
        <ChevronRight className="w-3.5 h-3.5 text-ink-soft shrink-0" />
      )}
      <Home className="w-4 h-4 text-ink shrink-0" />
      <span className="text-[13px] font-medium text-ink truncate">家目录 ~/</span>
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
                className="w-full flex items-center gap-1 pr-2 hover:bg-surface-2 rounded-lg transition-colors"
                style={{ paddingLeft: pad }}
                onClick={() => onToggle(path)}
                title={path}
              >
                {isOpen ? (
                  <ChevronDown className="w-3 h-3 text-ink-faint shrink-0" />
                ) : (
                  <ChevronRight className="w-3 h-3 text-ink-faint shrink-0" />
                )}
                {isOpen ? (
                  <FolderOpen className="w-3.5 h-3.5 text-warn shrink-0" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-warn shrink-0" />
                )}
                <span className="text-[13px] text-ink truncate">{n.name}</span>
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
                  className="block text-[12px] text-ink-faint"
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
            className={`w-full flex items-center gap-1.5 pr-2 rounded-lg transition-colors ${
              active ? 'bg-primary-soft' : 'hover:bg-surface-2'
            }`}
            style={{ paddingLeft: pad + 12 }}
            onClick={() => onFile(path)}
            title={path}
          >
            <FileText className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-primary' : 'text-info'}`} />
            <span
              className={`text-[13px] truncate ${active ? 'text-primary font-medium' : 'text-ink'}`}
            >
              {n.name}
            </span>
            <span className="ml-auto text-[10px] text-ink-faint font-mono shrink-0">
              {formatSize(n.size)}
            </span>
          </button>
        );
      })}
    </>
  );
}

/* ── 终端（设计稿：深色 #0d1117 + 亮色等宽字）────────────────── */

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

  /* 浅色终端（白底黑字）配色 */
  const lineColor = (k: TermLine['kind']) =>
    k === 'cmd'
      ? 'text-black'
      : k === 'err'
        ? 'text-red-600'
        : k === 'sys'
          ? 'text-amber-600'
          : k === 'info'
            ? 'text-sky-600'
            : 'text-black/80';

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 终端说明条（设计稿：绿点 + 标题 + bash 版本 + 提示行） */}
      <div className="px-4 py-2 border-b border-line-soft bg-surface/60 flex flex-col gap-0.5 shrink-0">
        <div className="flex items-center justify-between text-[13px] font-medium text-ink">
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-ok" />
            <span>工作区终端（普通用户 wsuser）</span>
          </div>
          <span className="font-mono text-[11px] text-ink-faint">bash · 家目录</span>
        </div>
        <p className="text-[11px] text-ink-soft flex items-center gap-2">
          在下方输入命令，在容器内执行（如 ls -la、pwd、python3 --version）
          <button
            className="ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-surface-3 text-ink-soft hover:text-ink text-[11px] transition-colors"
            onClick={clear}
            title="清空终端"
            disabled={running}
          >
            <Eraser className="w-3 h-3" /> 清空
          </button>
        </p>
      </div>

      {/* 输出区（白底黑字） */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto p-4 bg-white text-black font-mono text-[13px] leading-relaxed select-text"
        onClick={() => inputRef.current?.focus()}
      >
        {lines.length === 0 && !running && (
          <div className="text-black/55 space-y-1.5">
            <p>Cortex Container Sandbox · Linux x86_64</p>
            <p>Workspace mounted at: /home/wsuser</p>
            <p className="pt-2">权限：仅家目录可读写，无 root 权限；每条命令独立运行，不保留 cd / 变量。</p>
          </div>
        )}
        {lines.map((l, i) =>
          l.kind === 'cmd' ? (
            <div key={i} className="whitespace-pre-wrap break-words">
              <span className="text-cyan-700 font-medium">{prompt}</span>{' '}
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

      {/* 输入行（设计稿：$ 前缀 + 透明输入 + 执行按钮） */}
      <div className="px-3 pb-3 pt-1 flex items-end gap-2 border-t border-line-soft shrink-0">
        <span className="text-primary font-mono text-[13px] leading-6 pb-1.5 select-none font-semibold">
          $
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
          placeholder="输入系统命令…"
          className="flex-1 resize-none bg-transparent font-mono text-[13px] leading-6 text-ink placeholder:text-ink-faint outline-none border-0 py-1.5"
          spellCheck={false}
        />
        <button
          className="h-7 px-2.5 rounded-lg bg-surface-3 text-ink text-[12px] font-medium hover:bg-surface-4 transition-colors disabled:opacity-40"
          onClick={() => {
            void run(input);
            setInput('');
          }}
          disabled={running || !input.trim()}
        >
          执行 ↵
        </button>
      </div>
    </div>
  );
}
