import { memo, useState, useEffect, type ReactNode } from 'react';
import { Copy, ThumbsUp, ThumbsDown, RotateCw, MoreHorizontal, ChevronRight, Zap, Brain, Wrench } from 'lucide-react';
import { useDismiss } from '@/use-dismiss';

/** 从 AG-UI 消息里安全取文本 */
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
  return '';
}

/* ── 轻量 markdown → React（段落/标题/列表/表格/行内代码/加粗/代码块） ── */
function renderInline(text: string, keyPrefix: string, searchQuery = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(highlight(text.slice(last, m.index), searchQuery, `${keyPrefix}t${k}`));
    if (m[1]) nodes.push(<code key={`${keyPrefix}c${k++}`} className="stitch-code">{m[1].slice(1, -1)}</code>);
    else nodes.push(<strong key={`${keyPrefix}b${k++}`}>{m[2].slice(2, -2)}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(highlight(text.slice(last), searchQuery, `${keyPrefix}t${k}`));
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
    if (i < parts.length - 1) out.push(<mark key={`${keyPrefix}m${i}`} className="stitch-mark">{q}</mark>);
  });
  return out;
}

export const StitchMarkdown = ({ content, searchQuery = '' }: { content: string; searchQuery?: string }) => {
  const blocks = content.split(/```/);
  const out: ReactNode[] = [];
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b];
    if (b % 2 === 1) {
      // 代码块
      const lines = block.replace(/^\w*\n/, '').split('\n');
      out.push(
        <pre key={`pre${b}`} className="stitch-pre">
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
          <div key={`tbl${b}-${i}`} className="stitch-row">
            {cells.map((c, ci) => (
              <span key={ci} className="stitch-cell">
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
          <div key={`h${b}-${i}`} className="stitch-heading">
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
          <div key={`q${b}-${i}`} className="stitch-quote">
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
  return <div className="stitch-markdown">{out}</div>;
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

/* 头部：圆形 logo + 名称（WorkBuddy cr-agent__header） */
function AgentHeader() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="w-6 h-6 rounded-full bg-black flex items-center justify-center shrink-0">
        <Zap className="w-3.5 h-3.5 text-white" />
      </div>
      <span className="text-[14px] font-semibold text-black/90 tracking-tight">Cortex</span>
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
      <div className="mt-1.5 text-[13px] text-black/40">已处理 {sec}s</div>
      <div className="mt-1 flex items-center gap-2 text-[13px] text-black/40">
        <span className="w-1.5 h-1.5 rounded-full bg-black/35 animate-pulse" />
        思考中
        <span className="inline-block w-[2px] h-[14px] bg-black/40 animate-pulse rounded-full" />
      </div>
    </div>
  );
}

/* ── 过程项（按时序的 agent 轨迹：思考 / 工具调用） ── */
type NormTc = { id: string; functionName: string; args?: string };
type ProcessItem =
  | { kind: 'reasoning'; id: string; text: string }
  | { kind: 'tool'; id: string; tc: NormTc; result?: string };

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
        className="w-full h-[26px] flex items-center gap-2 text-[15px] text-black/55 hover:text-black/80 transition-colors text-left"
      >
        <ChevronRight className={`w-3.5 h-3.5 shrink-0 text-black/40 transition-transform ${open ? 'rotate-90' : ''}`} />
        {icon}
        <span className="truncate">{title}</span>
      </button>
      {open && <div className="pl-[22px] pr-1 py-1">{children}</div>}
    </section>
  );
}

/* 单个过程行：深度思考 或 工具调用（各自可展开看原文 / 参数 / 返回） */
function ProcessRow({ item }: { item: ProcessItem }) {
  if (item.kind === 'reasoning') {
    return (
      <MiniCollapse icon={<Brain className="w-4 h-4 shrink-0 text-black/35" />} title="深度思考">
        <p className="text-[13px] leading-relaxed text-black/45 whitespace-pre-wrap">{capText(item.text, 2500)}</p>
      </MiniCollapse>
    );
  }
  const { label, detail } = toolCallLabel(item.tc);
  return (
    <MiniCollapse
      icon={<Wrench className="w-4 h-4 shrink-0 text-black/35" />}
      title={
        <>
          {label}
          {detail ? ` ${detail}` : ''}
        </>
      }
    >
      <div className="space-y-2">
        {item.tc.args ? (
          <div>
            <div className="text-[11px] text-black/35 mb-1">调用参数</div>
            <pre className="stitch-pre !py-2 !text-[12px]">{prettyArgs(item.tc.args)}</pre>
          </div>
        ) : null}
        {item.result ? (
          <div>
            <div className="text-[11px] text-black/35 mb-1">返回结果</div>
            <div className="rounded-lg bg-[#f7f7f7] px-3 py-2 text-[12px] leading-relaxed text-black/60 whitespace-pre-wrap max-h-60 overflow-y-auto">
              {capText(item.result, 3000)}
            </div>
          </div>
        ) : (
          <div className="text-[12px] text-black/40 flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-black/35 animate-pulse" /> 运行中…
          </div>
        )}
      </div>
    </MiniCollapse>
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
        className="w-full h-[26px] flex items-center gap-2 text-[13px] text-black/50 hover:text-black/80 transition-colors"
      >
        <ChevronRight className={`w-3.5 h-3.5 shrink-0 text-black/40 transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${running ? 'bg-black/35 animate-pulse' : 'bg-black/40'}`} />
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

/* ── 助手消息操作行（对照 WorkBuddy：24px 图标，左对齐） ── */
function AssistantActions({ text, messageId }: { text: string; messageId: string }) {
  const [open, setOpen] = useState(false);
  const [vote, setVote] = useState<'up' | 'down' | null>(null);
  const box = useDismiss(open, () => setOpen(false));
  const doCopy = () => {
    if (text) navigator.clipboard?.writeText(text).catch(() => {});
  };
  const doCopyId = () => {
    navigator.clipboard?.writeText(messageId).catch(() => {});
    setOpen(false);
  };
  const btn =
    'h-6 w-6 rounded-md hover:bg-[#f2f2f2] flex items-center justify-center text-black/50 hover:text-black/80 transition-colors';
  return (
    <div className="flex items-center gap-0.5 pt-1 relative" ref={box}>
      <button type="button" className={btn} onClick={doCopy} title="复制">
        <Copy className="w-4 h-4" />
      </button>
      <button
        type="button"
        className={`${btn} ${vote === 'up' ? 'text-black' : ''}`}
        onClick={() => setVote((v) => (v === 'up' ? null : 'up'))}
        title="点赞"
      >
        <ThumbsUp className={`w-4 h-4 ${vote === 'up' ? 'fill-black/10' : ''}`} />
      </button>
      <button
        type="button"
        className={`${btn} ${vote === 'down' ? 'text-black' : ''}`}
        onClick={() => setVote((v) => (v === 'down' ? null : 'down'))}
        title="点踩"
      >
        <ThumbsDown className={`w-4 h-4 ${vote === 'down' ? 'fill-black/10' : ''}`} />
      </button>
      <button
        type="button"
        className={btn}
        title="重新生成（TODO(backend)：需接 Mastra 重新生成语义）"
      >
        <RotateCw className="w-4 h-4" />
      </button>
      <div className="relative">
        <button
          type="button"
          className={`${btn} ${open ? 'bg-[#f2f2f2] text-black/80' : ''}`}
          onClick={() => setOpen((v) => !v)}
          title="更多操作"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
        {open && (
          <div className="absolute bottom-9 left-0 w-48 rounded-xl border border-[#e6e6e6] bg-white shadow-[0_8px_24px_-8px_rgba(0,0,0,0.12)] p-1.5 z-30">
            <button
              type="button"
              onClick={() => {
                doCopy();
                setOpen(false);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
            >
              <Copy className="w-4 h-4 text-black/50" /> 复制消息
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
            >
              <ThumbsDown className="w-4 h-4 text-black/50" /> 提交反馈
              <span className="ml-auto text-[10px] text-black/30 font-mono">TODO(backend)</span>
            </button>
            <button
              type="button"
              onClick={doCopyId}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
            >
              <Copy className="w-4 h-4 text-black/50" /> 复制请求 ID
            </button>
          </div>
        )}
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

export interface StitchMessage {
  id: string;
  role: string;
  content: unknown;
  toolCalls?: RawToolCall[];
  /** AG-UI：role:"tool" 的消息用它关联到触发的 toolCall */
  toolCallId?: string;
}

/* ── 消息视图 slot（替换 CopilotChat 默认 messageView） ── */
export const StitchMessageView = memo(function StitchMessageView({
  messages,
  searchQuery = '',
  isRunning,
}: {
  messages: StitchMessage[];
  searchQuery?: string;
  /** CopilotKit 经 slot 透传的运行态：本轮 run 是否在进行（含工具执行期恒为真）。 */
  isRunning?: boolean;
}) {
  const hasMessages = messages.some((m) => m.role !== 'system');

  /* 把连续 assistant/reasoning/tool 消息合并成一个"轮次块"，并按消息原始顺序
     记录过程项（思考 / 工具调用）→ 还原 WorkBuddy 那种按时序的 agent 轨迹。
     对照 WorkBuddy：一个 cr-agent = 头部 + [深度思考…/工具行…] 折叠轨迹 + 回答 + 一行操作。 */
  type Group =
    | { kind: 'user'; id: string; text: string }
    | { kind: 'turn'; id: string; index: number; triggerId: string | null; items: ProcessItem[]; text: string };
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
      turn = { kind: 'turn', id: m.id, index: i, triggerId: lastUserId, items: [], text: '' };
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
      if (t && t.kind === 'tool') t.result = text;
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

  return (
    <div className="max-w-[835px] mx-auto px-8 py-6 space-y-7">
      {!hasMessages ? null : (
        <>
          {groups.map((g) => {
            if (g.kind === 'user') {
              return (
                <div key={g.id} className="flex justify-end">
                  <div className="bg-[#f2f2f2] text-black/90 text-[13px] leading-[19px] px-3 py-2 rounded-[16px_16px_0_0] max-w-[85%]">
                    {searchQuery ? highlight(g.text, searchQuery, `u${g.id}`) : g.text}
                  </div>
                </div>
              );
            }
            const hasContent = g.items.length > 0 || g.text.length > 0;
            if (!hasContent) return null; // 空 assistant 占位块（仅空白 token）不渲染
            const isCurrent = g === lastTurn;
            const elapsed = elapsedFor(g.triggerId);
            // 本轮在进行中（isRunning 恒真，含工具执行期）且尚无文字 → 显示"已处理 Xs / 思考中"
            const showThinking = isCurrent && running && !g.text;
            return (
              <div key={g.id}>
                <AgentHeader />
                <div className="mt-1.5 text-[15px] leading-[1.75] text-black/90">
                  {/* 过程轨迹：按时序的思考 + 工具调用（对照 WorkBuddy cr-collapse 外层，默认收起） */}
                  {g.items.length ? <ProcessCollapse items={g.items} running={isCurrent && running} elapsedMs={elapsed} /> : null}
                  {/* 正文（15px / 行高 1.75，对照 WorkBuddy cr-markdown p） */}
                  {showThinking ? (
                    <ThinkingBody startedAt={startedAt} />
                  ) : g.text ? (
                    <StitchMarkdown content={g.text} searchQuery={searchQuery} />
                  ) : null}
                </div>
                {/* 底部操作行 + 状态：本轮已结束且有文字 → 显示真实耗时 */}
                {!running && g.text ? <AssistantActions text={g.text} messageId={g.id} /> : null}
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
      )}
    </div>
  );
});
