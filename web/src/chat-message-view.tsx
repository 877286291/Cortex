import { memo, useState, useEffect, type ReactNode } from 'react';
import { useAgent } from '@copilotkit/react-core/v2';
import { Copy, Check, RotateCw, MoreHorizontal, ChevronRight, Zap, Brain, Wrench, GitBranch, SearchCheck, TerminalSquare, Gauge, BarChart3, FileText, Link2, HelpCircle, ExternalLink, PackageOpen } from 'lucide-react';
import { useDismiss } from '@/use-dismiss';
import { copyText } from '@/copy-text';

/** 从 AG-UI 消息里安全取文本（对象工具结果 → JSON 字符串，便于富渲染识别） */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && typeof p === 'object' && 'text' in p && typeof (p as { text: unknown }).text === 'string')
          return (p as { text: string }).text;
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object') {
    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }
  return '';
}

/* ── 轻量 markdown → React（段落/标题/列表/表格/行内代码/加粗/链接/代码块） ── */

/** 安全的链接目标：仅 http(s)，其余一律当纯文本。 */
function safeHref(u: string): string | null {
  const t = u.trim();
  if (/^https?:\/\//i.test(t)) return t;
  return null;
}

/** 渲染一段含链接的文本：[text](url) 显式链接 + 裸 URL 自动转链接。 */
function renderWithLinks(text: string, keyPrefix: string, searchQuery = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  // [text](url)  或  裸 URL（https?://…，避免把中文/标点吞进链接）
  const re =
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|((?:https?:\/\/)[^\s<>()\u4e00-\u9fff]+[^\s.,;:!?)\u4e00-\u9fff])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(highlight(text.slice(last, m.index), searchQuery, `${keyPrefix}t${k++}`));
    if (m[1] && m[2]) {
      // 显式 [text](url)
      nodes.push(
        <a
          key={`${keyPrefix}a${k++}`}
          href={safeHref(m[2]) ?? m[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="chat-link"
        >
          {highlight(m[1], searchQuery, `${keyPrefix}at${k}`)}
        </a>,
      );
    } else if (m[3]) {
      const url = m[3];
      const clean = url.replace(/[),;:!?]+$/, '');
      nodes.push(
        <a
          key={`${keyPrefix}a${k++}`}
          href={safeHref(clean) ?? url}
          target="_blank"
          rel="noopener noreferrer"
          className="chat-link"
        >
          {highlight(clean, searchQuery, `${keyPrefix}au${k}`)}
        </a>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(highlight(text.slice(last), searchQuery, `${keyPrefix}t${k++}`));
  return nodes;
}

function renderInline(text: string, keyPrefix: string, searchQuery = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(...renderWithLinks(text.slice(last, m.index), `${keyPrefix}s${k}`, searchQuery));
    if (m[1]) nodes.push(<code key={`${keyPrefix}c${k++}`} className="chat-code">{m[1].slice(1, -1)}</code>);
    else nodes.push(<strong key={`${keyPrefix}b${k++}`}>{m[2].slice(2, -2)}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(...renderWithLinks(text.slice(last), `${keyPrefix}s${k}`, searchQuery));
  return nodes;
}

/** 把文本按查询词切开，命中部分高亮（对话内搜索用） */
function highlight(text: string, q: string, keyPrefix: string): ReactNode {
  if (!q) return text;
  const parts = text.split(q);
  if (parts.length === 1) return text;
  const out: ReactNode[] = [];
  parts.forEach((p, i) => {
    if (p) out.push(p);
    if (i < parts.length - 1) out.push(<mark key={`${keyPrefix}m${i}`} className="chat-mark">{q}</mark>);
  });
  return out;
}

export const ChatMarkdown = ({ content, searchQuery = '' }: { content: string; searchQuery?: string }) => {
  const blocks = content.split(/```/);
  const out: ReactNode[] = [];
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b];
    if (b % 2 === 1) {
      // 代码块
      const lines = block.replace(/^\w*\n/, '').split('\n');
      out.push(
        <pre key={`pre${b}`} className="chat-pre">
          {lines.map((l, i) => (
            <div key={i} className="flex">
              <span className="w-7 text-right pr-3 select-none text-white/40">{i + 1}</span>
              <span className="whitespace-pre-wrap">{l}</span>
            </div>
          ))}
        </pre>,
      );
      continue;
    }
    const lines = block.split('\n');
    let para: string[] = [];
    let listItems: string[] = [];
    const flushPara = (key: string) => {
      if (para.length) {
        out.push(<p key={key}>{renderInline(para.join(' '), key, searchQuery)}</p>);
        para = [];
      }
    };
    const flushList = (key: string) => {
      if (listItems.length) {
        out.push(
          <ul key={key}>
            {listItems.map((li, i) => (
              <li key={i}>{renderInline(li, `${key}li${i}`, searchQuery)}</li>
            ))}
          </ul>,
        );
        listItems = [];
      }
    };
    lines.forEach((raw, i) => {
      const line = raw.trimEnd();
      if (!line.trim()) {
        flushPara(`p${b}-${i}`);
        flushList(`ul${b}-${i}`);
        return;
      }
      if (line.startsWith('|') && line.endsWith('|') && line.includes('---')) return; // 表格分隔行
      if (line.startsWith('|') && line.endsWith('|')) {
        flushPara(`p${b}-${i}`);
        flushList(`ul${b}-${i}`);
        const cells = line.slice(1, -1).split('|').map((c) => c.trim());
        out.push(
          <div key={`tbl${b}-${i}`} className="chat-row">
            {cells.map((c, ci) => (
              <span key={ci} className="chat-cell">
                {renderInline(c, `${b}${i}${ci}`, searchQuery)}
              </span>
            ))}
          </div>,
        );
        return;
      }
      const h = line.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        flushPara(`p${b}-${i}`);
        flushList(`ul${b}-${i}`);
        out.push(
          <div key={`h${b}-${i}`} className="chat-heading">
            {renderInline(h[2], `${b}-${i}`, searchQuery)}
          </div>,
        );
        return;
      }
      const li = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
      if (li) {
        flushPara(`p${b}-${i}`);
        listItems.push(li[1]);
        return;
      }
      if (line.startsWith('> ')) {
        flushPara(`p${b}-${i}`);
        flushList(`ul${b}-${i}`);
        out.push(
          <div key={`q${b}-${i}`} className="chat-quote">
            {renderInline(line.slice(2), `${b}-${i}`, searchQuery)}
          </div>,
        );
        return;
      }
      para.push(line);
    });
    flushPara(`p${b}-end`);
    flushList(`ul${b}-end`);
  }
  return <div className="chat-markdown">{out}</div>;
}

/* ── 计时状态（模块级：CopilotKit 每次更新都会重挂载 messageView，必须放组件外才不丢） ── */
const turnStartMs = new Map<string, number>(); // 本轮开始（isRunning 首次为真）
const turnEndMs = new Map<string, number>(); // 本轮结束（isRunning 转假，冻结真实耗时）

/** 耗时格式化：≥60s 显示 1m54s，否则 12s */
function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m${r}s` : `${m}m`;
}

/* 欢迎屏（新会话/空线程时替代默认欢迎屏：标题 + 提示，composer 由 CopilotChat 底部槽位提供） */
const WELCOME_SUGGESTIONS = [
  { icon: Brain, title: '帮我梳理一下', desc: '把一份长文档提炼成要点清单' },
  { icon: Wrench, title: '写段脚本', desc: '生成处理数据的 Python 脚本' },
  { icon: GitBranch, title: '分析这段代码', desc: '找出潜在问题并给出修改建议' },
  { icon: SearchCheck, title: '查个资料', desc: '联网搜索并总结可靠来源' },
] as const;

export function ChatWelcome() {
  return (
    <div className="min-h-full flex flex-col items-center justify-center px-8 py-10">
      <div className="w-full max-w-[900px] flex flex-col items-center">
        <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary-soft text-primary-soft-fg shadow-sm">
          <Zap className="h-7 w-7" fill="currentColor" />
        </div>
        <h1 className="font-display text-[32px] font-bold text-ink leading-[44px] tracking-tight">
          今天想做什么？
        </h1>
        <p className="mt-3 text-[15px] text-ink-soft">
          查询、计算、写代码、跑命令、查资料——说目标，我来搞定。
        </p>

        <div className="mt-10 grid w-full max-w-[760px] grid-cols-1 gap-3 sm:grid-cols-2">
          {WELCOME_SUGGESTIONS.map((s) => (
            <button
              key={s.title}
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('cortex:welcome-suggest', { detail: s.desc }))}
              className="group flex items-start gap-3 rounded-2xl border border-line-soft bg-surface px-4 py-3.5 text-left transition-all hover:border-primary/40 hover:bg-primary-soft/40"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-surface-2 text-ink-soft transition-colors group-hover:bg-white group-hover:text-primary">
                <s.icon className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-[14px] font-medium text-ink">{s.title}</span>
                <span className="mt-0.5 block text-[12.5px] leading-relaxed text-ink-soft">{s.desc}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/* 头部：方形主色 logo + 名称（Stitch 设计稿：rounded 方块 + Cortex 主色） */
function AgentHeader() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="h-5 w-5 rounded bg-primary text-primary-fg flex items-center justify-center shrink-0">
        <Zap className="w-3 h-3" fill="currentColor" />
      </div>
      <span className="text-[13px] font-semibold text-primary tracking-tight">Cortex</span>
    </div>
  );
}

/* 思考中（本轮尚无文字）：已处理 Xs 实时累加 + 思考中 */
function ThinkingBody({ startedAt }: { startedAt: number | undefined }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 500);
    return () => window.clearInterval(t);
  }, []);
  const sec = Math.max(0, Math.floor((Date.now() - (startedAt ?? Date.now())) / 1000));
  return (
    <div>
      <div className="mt-1.5 text-[13px] text-ink-soft">已处理 {sec}s</div>
      <div className="mt-1 flex items-center gap-2 text-[13px] text-ink-soft">
        <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
        思考中
        <span className="inline-block w-[2px] h-[14px] bg-primary/50 animate-pulse rounded-full" />
      </div>
    </div>
  );
}

/* ── 过程项（按时序的 agent 轨迹：思考 / 工具调用） ── */
type NormTc = { id: string; functionName: string; args?: string };
type ProcessItem =
  | { kind: 'reasoning'; id: string; text: string }
  | { kind: 'tool'; id: string; tc: NormTc; result?: string; rawResult?: unknown };

function capText(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n…（已截断）` : s;
}
function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

/* 工具调用 → 人类可读标签（对照 WorkBuddy：图标 + 中文动词 + 参数摘要） */
function toolCallLabel(tc: { functionName: string; args?: string }): { label: string; detail: string } {
  let obj: Record<string, unknown> = {};
  if (tc.args) {
    try {
      obj = typeof tc.args === 'string' ? (JSON.parse(tc.args) as Record<string, unknown>) : (tc.args as Record<string, unknown>);
    } catch {
      /* 非 JSON，保留原始串 */
    }
  }
  const pick = (keys: string[]): string => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const first = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
  const name = (tc.functionName || '').toLowerCase();
  let label = tc.functionName || '工具';
  let detail = '';
  if (/research|调研|deepresearch|deep_research/.test(name)) {
    label = '深度调研';
    detail = pick(['task', 'topic', 'query', 'question']);
  } else if (/websearch|web_search|searchweb|search_page|\bsearch\b/.test(name)) {
    label = '网页搜索';
    detail = pick(['query', 'q', 'keyword', 'keywords']);
  } else if (/write|createfile|create_file|savefile|save_file/.test(name)) {
    label = '写入文件';
    detail = pick(['path', 'file_path', 'filename']);
  } else if (/readfile|read_file|^\s*read\b/.test(name)) {
    label = '读取文件';
    detail = pick(['path', 'file_path']);
  } else if (/bash|shell|exec|command|terminal|\brun\b/.test(name)) {
    label = '运行命令';
    detail = pick(['command', 'cmd']);
  } else {
    detail = first(pick(['query', 'path', 'command', 'task', 'input', 'message', 'url'])) || first(tc.args || '');
  }
  return { label, detail: first(detail) };
}

/* 可折叠小条（对照 WorkBuddy cr-collapse：12px 箭头 + 图标 + 标题，默认收起） */
function MiniCollapse({ icon, title, defaultOpen = false, children }: { icon: ReactNode; title: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full h-[26px] flex items-center gap-2 text-[15px] text-ink-soft hover:text-ink transition-colors text-left"
      >
        <ChevronRight className={`w-3.5 h-3.5 shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
        {icon}
        <span className="truncate">{title}</span>
      </button>
      {open && <div className="pl-[22px] pr-1 py-1">{children}</div>}
    </section>
  );
}

/* ── 桥接工具：show_widget / present_files / askUserQuestion 的富渲染 ──
   工具返回一个带 kind 的 JSON 对象；前端据此渲染为富卡片（而非普通文本结果）。 */

interface WidgetPayload {
  kind: 'widget';
  title: string;
  html: string;
  note?: string;
}
interface PresentPayload {
  kind: 'present_files';
  items: { target: string; label: string; description?: string; kind: 'file' | 'link' }[];
}
interface AskPayload {
  kind: 'ask';
  question: string;
  options: string[];
  allow_multiple?: boolean;
}

/** 从工具返回（对象或 JSON 字符串）里识别桥接工具载荷。 */
function bridgePayload(resultText?: string, rawResult?: unknown): WidgetPayload | PresentPayload | AskPayload | null {
  const tryParse = (v: unknown): any => {
    if (v && typeof v === 'object') return v;
    if (typeof v === 'string' && v.trim()) {
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    }
    return null;
  };
  const obj = tryParse(rawResult) ?? tryParse(resultText);
  if (!obj || typeof obj !== 'object') return null;
  const kind = (obj as { kind?: string }).kind;
  if (kind === 'widget' && typeof obj.html === 'string') return obj as WidgetPayload;
  if (kind === 'present_files' && Array.isArray(obj.items)) return obj as PresentPayload;
  if (kind === 'ask' && Array.isArray(obj.options)) return obj as AskPayload;
  return null;
}

/** show_widget：沙箱 iframe 渲染内联 SVG/HTML。 */
function WidgetCard({ p }: { p: WidgetPayload }) {
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:12px;background:transparent;font-family:-apple-system,Segoe UI,Roboto,system-ui,sans-serif;color:#0f172a;}
    *{box-sizing:border-box} img,svg{max-width:100%}
  </style></head><body>${p.html}</body></html>`;
  return (
    <div className="rounded-xl border border-line-soft bg-surface overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line-soft/60 bg-surface-2">
        <BarChart3 className="w-4 h-4 shrink-0 text-primary" />
        <span className="text-[13px] font-semibold text-ink truncate">{p.title}</span>
      </div>
      <iframe
        title={p.title}
        srcDoc={srcDoc}
        // 模型产出的 widget 常需要 JS（算数值、绑交互），放行脚本但保持
        // 隔离：不配 allow-same-origin，iframe 视为独立源，碰不到页面 cookie/存储。
        sandbox="allow-scripts"
        className="w-full h-[300px] bg-white"
      />
      {p.note ? <div className="px-3 py-1.5 text-[12px] text-ink-soft border-t border-line-soft/60">{p.note}</div> : null}
    </div>
  );
}

/** present_files：文件/链接卡片（文件→打开工作区标签；链接→新标签页）。 */
function PresentFilesCard({ p }: { p: PresentPayload }) {
  return (
    <div className="rounded-xl border border-line-soft bg-surface overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line-soft/60 bg-surface-2">
        <PackageOpen className="w-4 h-4 shrink-0 text-primary" />
        <span className="text-[13px] font-semibold text-ink">文件与链接</span>
      </div>
      <div className="p-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
        {p.items.map((it, i) =>
          it.kind === 'link' ? (
            <a
              key={i}
              href={it.target}
              target="_blank"
              rel="noopener noreferrer"
              className="group flex items-center gap-2.5 rounded-lg border border-line-soft/70 bg-surface-2 px-3 py-2.5 hover:border-primary/40 hover:bg-primary-soft/40 transition-colors"
            >
              <Link2 className="w-4 h-4 shrink-0 text-ink-soft group-hover:text-primary" />
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-ink truncate">{it.label}</p>
                {it.description ? <p className="text-[11px] text-ink-soft truncate">{it.description}</p> : null}
              </div>
              <ExternalLink className="w-3.5 h-3.5 ml-auto shrink-0 text-ink-faint" />
            </a>
          ) : (
            <button
              key={i}
              type="button"
              onClick={() =>
                window.dispatchEvent(new CustomEvent('cortex:open-file', { detail: it.target }))
              }
              className="group flex items-center gap-2.5 rounded-lg border border-line-soft/70 bg-surface-2 px-3 py-2.5 text-left hover:border-primary/40 hover:bg-primary-soft/40 transition-colors"
              title={it.target}
            >
              <FileText className="w-4 h-4 shrink-0 text-ink-soft group-hover:text-primary" />
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-ink truncate">{it.label}</p>
                {it.description ? <p className="text-[11px] text-ink-soft truncate">{it.description}</p> : null}
              </div>
            </button>
          ),
        )}
      </div>
    </div>
  );
}

/** askUserQuestion：问题 + 可点选项（点击直接回填并提交答案）。 */
function AskCard({ p, onSubmit }: { p: AskPayload; onSubmit?: (text: string) => void }) {
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const toggle = (i: number, label: string) => {
    if (p.allow_multiple) {
      setPicked((cur) => {
        const next = new Set(cur);
        if (next.has(i)) next.delete(i);
        else next.add(i);
        return next;
      });
    } else {
      const text = `关于「${p.question}」，我选择：${label}`;
      setPicked(new Set([i]));
      onSubmit?.(text);
    }
  };
  const confirmMulti = () => {
    if (!picked.size) return;
    const labels = [...picked].map((i) => p.options[i]).join('、');
    onSubmit?.(`关于「${p.question}」，我选择：${labels}`);
  };
  return (
    <div className="rounded-xl border border-primary/30 bg-primary-soft/30 overflow-hidden">
      <div className="flex items-start gap-2 px-3 py-2.5 bg-primary-soft/50">
        <HelpCircle className="w-4 h-4 shrink-0 text-primary mt-0.5" />
        <span className="text-[13.5px] font-semibold text-ink leading-snug">{p.question}</span>
      </div>
      <div className="p-2.5 flex flex-col gap-1.5">
        {p.options.map((opt, i) => {
          const on = picked.has(i);
          return (
            <button
              key={i}
              type="button"
              onClick={() => toggle(i, opt)}
              className={`w-full flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors ${
                on
                  ? 'border-primary bg-primary text-primary-fg'
                  : 'border-line-soft bg-surface text-ink hover:border-primary/40 hover:bg-primary-soft/40'
              }`}
            >
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                  p.allow_multiple ? 'rounded-md' : 'rounded-full'
                } ${on ? 'border-current' : 'border-line'}`}
              >
                {on ? <Check className="w-3 h-3" /> : null}
              </span>
              <span className="truncate">{opt}</span>
            </button>
          );
        })}
        {p.allow_multiple && picked.size > 0 && (
          <button
            type="button"
            onClick={confirmMulti}
            className="mt-1 self-end rounded-lg bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-fg hover:opacity-90 transition-opacity"
          >
            确认（已选 {picked.size} 项）
          </button>
        )}
      </div>
    </div>
  );
}

/* 单个过程行：深度思考 或 工具调用（设计稿：工具调用=独立卡片，头=图标+名称+状态，体=参数+输出） */
function ProcessRow({ item }: { item: ProcessItem }) {
  if (item.kind === 'reasoning') {
    return (
      <MiniCollapse icon={<Brain className="w-4 h-4 shrink-0 text-ink-faint" />} title="深度思考">
        <p className="text-[13px] leading-relaxed text-ink-soft whitespace-pre-wrap">{capText(item.text, 2500)}</p>
      </MiniCollapse>
    );
  }
  const { label, detail } = toolCallLabel(item.tc);
  return (
    <div className="border border-line-soft bg-surface-2 rounded-xl p-3.5 flex flex-col gap-2.5">
      {/* 卡片头：图标 + 工具调用名 + 状态 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Wrench className="w-4 h-4 shrink-0 text-info" />
          <span className="text-[13px] font-semibold text-ink truncate">
            工具调用：{label}
            {detail ? <span className="text-ink-soft font-normal"> {detail}</span> : null}
          </span>
        </div>
        {item.result ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ok shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-ok" />
            已完成
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-primary shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
            执行中
          </span>
        )}
      </div>
      {/* 调用参数（默认收起，展开看原文） */}
      {item.tc.args ? (
        <MiniCollapse icon={<GitBranch className="w-3.5 h-3.5 shrink-0 text-ink-faint" />} title="调用参数">
          <pre className="chat-pre !rounded-lg !py-2 !text-[12px]">{prettyArgs(item.tc.args)}</pre>
        </MiniCollapse>
      ) : null}
      {/* 返回结果 */}
      {item.result ? (
        <div className="rounded-lg bg-surface border border-line-soft/60 px-3 py-2 text-[12px] leading-relaxed text-ink whitespace-pre-wrap max-h-60 overflow-y-auto">
          {capText(item.result, 3000)}
        </div>
      ) : (
        <div className="text-[12px] text-ink-soft flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" /> 运行中…
        </div>
      )}
    </div>
  );
}

/* 过程折叠区（WorkBuddy cr-collapse 外层）：头=总耗时，展开=按时序的思考/工具轨迹 */
function ProcessCollapse({ items, running, elapsedMs }: { items: ProcessItem[]; running: boolean; elapsedMs?: number }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const title = running
    ? `处理中${elapsedMs != null ? ` · ${fmtDuration(elapsedMs)}` : ''}`
    : `已完成${elapsedMs != null ? ` · ${fmtDuration(elapsedMs)}` : ''}`;
  return (
    <section className="mb-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full h-[26px] flex items-center gap-2 text-[13px] text-ink-soft hover:text-ink transition-colors"
      >
        <ChevronRight className={`w-3.5 h-3.5 shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${running ? 'bg-primary animate-pulse' : 'bg-ok'}`} />
        <span>{title}</span>
      </button>
      {open && (
        <div className="pl-[22px] pr-1 py-1 space-y-0.5">
          {items.map((it, i) => (
            <ProcessRow key={it.id || `pi${i}`} item={it} />
          ))}
        </div>
      )}
    </section>
  );
}

/* ── 助手消息操作行：复制/重新生成/更多（无点赞；状态与耗时已在顶部思考行显示） ── */
function AssistantActions({ text, messageId, agentId }: { text: string; messageId: string; agentId: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const box = useDismiss(open, () => setOpen(false));
  const { agent, isReady } = useAgent({ agentId });
  const doCopy = async () => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };
  /** 重新生成：截断到最后一轮用户消息（丢弃该轮起的助手回复/工具消息），原样重跑。
      agent 运行时无副作用地重发 /copilotkit（stateless），客户端消息列表即新答案。 */
  const doRegenerate = async () => {
    if (!isReady || regenerating) return;
    const msgs = agent.messages as { id?: string; role?: string }[];
    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return;
    if (lastUserIdx === msgs.length - 1) return; // 本轮没有助手回复可重生成
    setRegenerating(true);
    try {
      agent.setMessages(msgs.slice(0, lastUserIdx + 1));
      await agent.runAgent({}).catch(() => {/* 运行错误已由 SSE 事件呈现 */});
    } finally {
      setRegenerating(false);
    }
  };
  const doCopyId = async () => {
    await copyText(messageId);
    setOpen(false);
  };
  const btn =
    'h-7 w-7 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors';
  return (
    <div className="flex items-center justify-start pt-2 relative" ref={box}>
      <div className="flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          className={`${btn} ${copied ? 'text-ok' : ''}`}
          onClick={() => void doCopy()}
          title={copied ? '已复制' : '复制'}
        >
          {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
        </button>
        <button
          type="button"
          className={btn}
          disabled={!isReady || regenerating}
          onClick={() => void doRegenerate()}
          title="重新生成（基于本轮提问重新回答）"
        >
          <RotateCw className={`w-4 h-4 ${regenerating ? 'animate-spin' : ''}`} />
        </button>
        <div className="relative">
          <button
            type="button"
            className={`${btn} ${open ? 'bg-surface-3 text-ink' : ''}`}
            onClick={() => setOpen((v) => !v)}
            title="更多操作"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {open && (
            <div className="absolute bottom-9 left-0 w-48 rounded-xl border border-line-soft bg-surface shadow-[0_8px_24px_-8px_rgba(15,23,42,0.12)] p-1.5 z-30">
              <button
                type="button"
                onClick={() => {
                  doCopy();
                  setOpen(false);
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-surface-3 text-sm text-ink transition-colors"
              >
                <Copy className="w-4 h-4 text-ink-soft" /> 复制消息
              </button>
              <button
                type="button"
                onClick={doCopyId}
                className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-surface-3 text-sm text-ink transition-colors"
              >
                <Copy className="w-4 h-4 text-ink-soft" /> 复制请求 ID
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* CopilotKit 的 toolCall 形状：{ id, type:'function', function:{ name, arguments } }；
   兼容旧的扁平 { functionName, args }。统一归一化成 { id, functionName, args }。 */
type RawToolCall = { id?: string; functionName?: string; args?: string; function?: { name?: string; arguments?: string } };
function normToolCall(tc: RawToolCall, i: number): { id: string; functionName: string; args?: string } {
  return {
    id: tc.id || `tc${i}`,
    functionName: tc.function?.name || tc.functionName || '',
    args: tc.function?.arguments ?? tc.args,
  };
}

export interface ChatMessage {
  id: string;
  role: string;
  content: unknown;
  toolCalls?: RawToolCall[];
  /** AG-UI：role:"tool" 的消息用它关联到触发的 toolCall */
  toolCallId?: string;
}

/* ── 消息视图 slot（替换 CopilotChat 默认 messageView） ── */
export const ChatMessageView = memo(function ChatMessageView({
  messages,
  searchQuery = '',
  isRunning,
  onSubmitAnswer,
  agentId = 'coordinatorAgent',
}: {
  messages: ChatMessage[];
  searchQuery?: string;
  /** CopilotKit 经 slot 透传的运行态：本轮 run 是否在进行（含工具执行期恒为真）。 */
  isRunning?: boolean;
  /** askUserQuestion 选项点击后：把答案作为一条用户消息直接提交。 */
  onSubmitAnswer?: (text: string) => void;
  /** 用于「重新生成」：绑定到对应 agent 实例 */
  agentId?: string;
}) {
  const hasMessages = messages.some((m) => m.role !== 'system');

  /* 把连续 assistant/reasoning/tool 消息合并成一个"轮次块"，并按消息原始顺序
     记录过程项（思考 / 工具调用）→ 还原 WorkBuddy 那种按时序的 agent 轨迹。
     对照 WorkBuddy：一个 cr-agent = 头部 + [深度思考…/工具行…] 折叠轨迹 + 回答 + 一行操作。 */
  type Group =
    | { kind: 'user'; id: string; text: string }
    | { kind: 'turn'; id: string; index: number; triggerId: string | null; items: ProcessItem[]; bridge: { item: ProcessItem; payload: WidgetPayload | PresentPayload | AskPayload }[]; text: string };
  const groups: Group[] = [];
  let lastUserId: string | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system') continue;
    // trim：流式首块常是纯空白（模型先吐一个空格/换行）。不 trim 的话 g.text 会
    // 变成 " "（truthy 但渲染为空），导致"思考中"被 !g.text 关掉、又没正文 → 空盒子。
    const text = contentText(m.content).trim();
    if (m.role === 'user') {
      groups.push({ kind: 'user', id: m.id, text });
      lastUserId = m.id;
      continue;
    }
    /* 保证当前消息归属到一个 turn（assistant/reasoning/tool 都算同轮），并维护其过程项。 */
    const prev = groups[groups.length - 1];
    let turn: Group;
    if (prev && prev.kind === 'turn') {
      turn = prev;
    } else {
      turn = { kind: 'turn', id: m.id, index: i, triggerId: lastUserId, items: [], bridge: [], text: '' };
      groups.push(turn);
    }
    if (m.role === 'reasoning' && text) {
      turn.items.push({ kind: 'reasoning', id: m.id, text });
    } else if (m.role === 'assistant') {
      if (m.toolCalls?.length) for (const tc of m.toolCalls) {
        const n = normToolCall(tc, turn.items.length);
        turn.items.push({ kind: 'tool', id: n.id, tc: n });
      }
      if (text) turn.text = turn.text ? `${turn.text}\n\n${text}` : text;
    } else if (m.role === 'tool') {
      /* 把工具返回挂到对应的 toolCallId 上（AG-UI：role:"tool" 带 toolCallId） */
      const t = turn.items.find((it) => it.kind === 'tool' && it.tc.id === (m as { toolCallId?: string }).toolCallId);
      if (t && t.kind === 'tool') {
        t.result = text;
        t.rawResult = m.content; // 对象工具结果（桥接工具）原样保留
        // 桥接工具（show_widget/present_files/askUserQuestion）→ 提取到主区渲染
        const bp = bridgePayload(text, m.content);
        if (bp) turn.bridge.push({ item: t, payload: bp });
      }
    }
    turn.index = i;
  }

  /* 每轮起点 / 终点（模块级 map，跨重挂载不丢）。
     runKey 用"触发本轮的最后一条用户消息 id"——它在本轮（思考→流式→完成）全程稳定。 */
  const lastUser = [...groups].reverse().find((g) => g.kind === 'user');
  const last = groups[groups.length - 1];
  const runKey = lastUser ? `user:${lastUser.id}` : 'none';
  const lastTurn = last && last.kind === 'turn' ? last : null;
  /* 本轮是否在进行：完全以 CopilotKit 经 slot 透传的真实运行态 isRunning（= agent.isRunning）为准。
     它在整个 run（思考→调工具→回答）期间恒为真，工具执行期也不例外。 */
  const running = isRunning === true;

  /* 计时（模块级 map，跨重挂载不丢），只认真实运行态切换，不再靠"内容静默 700ms"猜结束：
     - isRunning 首次为真 → 记起点，并 force 一次重渲染让思考块立刻出现
     - isRunning 转假 → 记终点，冻结真实耗时（对齐 WorkBuddy"已完成 1m54s"）
     旧逻辑在多步 agent（协调→调工具→回答）里会在工具执行期（几秒无 token）误判
     "已完成"，导致正文还空着就显示完成、模型返回后才恢复。 */
  const [, force] = useState(0);
  useEffect(() => {
    if (running) {
      if (!turnStartMs.has(runKey)) {
        turnStartMs.set(runKey, Date.now());
        force((n) => n + 1);
      }
      turnEndMs.delete(runKey);
    } else if (turnStartMs.has(runKey) && !turnEndMs.has(runKey)) {
      turnEndMs.set(runKey, Date.now()); // 流完成 → 冻结终点
    }
  });

  const startedAt = turnStartMs.get(runKey);

  /* 任意轮次耗时：完成=终点−起点；进行中=实时累加；无起点=undefined（历史/刷新后不显示） */
  const elapsedFor = (triggerId: string | null): number | undefined => {
    if (!triggerId) return undefined;
    const key = `user:${triggerId}`; // 与计时 map 的 key（runKey）保持一致
    const s = turnStartMs.get(key);
    if (s == null) return undefined;
    const e = turnEndMs.get(key);
    return e != null ? e - s : Date.now() - s;
  };

  if (!hasMessages) return <ChatWelcome />;

  return (
    <div className="max-w-[835px] mx-auto px-8 py-6 space-y-7">
      <>
          {groups.map((g) => {
            if (g.kind === 'user') {
              return (
                <div key={g.id} className="flex flex-col items-end gap-1.5">
                  <div className="bg-surface-4 text-ink text-[14px] leading-relaxed px-4 py-3 rounded-2xl rounded-tr-md max-w-[85%]">
                    {searchQuery ? highlight(g.text, searchQuery, `u${g.id}`) : g.text}
                  </div>
                </div>
              );
            }
            const hasContent =
              g.items.length > 0 || g.text.length > 0 || g.bridge.length > 0;
            if (!hasContent) return null; // 空 assistant 占位块（仅空白 token）不渲染
            const isCurrent = g === lastTurn;
            const elapsed = elapsedFor(g.triggerId);
            // 本轮在进行中（isRunning 恒真，含工具执行期）且尚无文字 → 显示"已处理 Xs / 思考中"
            const showThinking = isCurrent && running && !g.text;
            return (
              <div key={g.id}>
                <AgentHeader />
                <div className="mt-1.5 text-[15px] leading-[1.75] text-ink">
                  {/* 过程轨迹：按时序的思考 + 工具调用（对照 WorkBuddy cr-collapse 外层，默认收起） */}
                  {g.items.length ? <ProcessCollapse items={g.items} running={isCurrent && running} elapsedMs={elapsed} /> : null}
                  {/* 正文（15px / 行高 1.75，对照 WorkBuddy cr-markdown p） */}
                  {showThinking && g.items.length === 0 ? (
                    <ThinkingBody startedAt={startedAt} />
                  ) : g.text ? (
                    <ChatMarkdown content={g.text} searchQuery={searchQuery} />
                  ) : null}
                  {/* 桥接工具富卡片：show_widget / present_files / askUserQuestion（主区可见，不折叠） */}
                  {g.bridge.length ? (
                    <div className="mt-2.5 flex flex-col gap-2.5">
                      {g.bridge.map((b) => (
                        <div key={b.item.id}>
                          {b.payload.kind === 'widget' && <WidgetCard p={b.payload} />}
                          {b.payload.kind === 'present_files' && <PresentFilesCard p={b.payload} />}
                          {b.payload.kind === 'ask' && <AskCard p={b.payload} onSubmit={onSubmitAnswer} />}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
                {/* 底部操作行（复制/重新生成/更多），本轮结束且有文字时显示 */}
                {!running && g.text ? (
                  <AssistantActions text={g.text} messageId={g.id} agentId={agentId} />
                ) : null}
              </div>
            );
          })}
          {/* 运行中但助手尚未产出 turn（刚发送、等首 token）→ 独立 Cortex 思考块 */}
          {running && lastUser && (lastTurn == null || lastTurn.triggerId !== lastUser.id) && startedAt != null ? (
            <div>
              <AgentHeader />
              <ThinkingBody startedAt={startedAt} />
            </div>
          ) : null}
      </>
    </div>
  );
});
