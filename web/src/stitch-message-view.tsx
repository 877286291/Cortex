import { memo, type ReactNode } from 'react';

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

function fmtTime(d: Date = new Date()) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── 轻量 markdown → React（段落/标题/列表/表格/行内代码/加粗/代码块） ── */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1]) nodes.push(<code key={`${keyPrefix}c${k++}`} className="stitch-code">{m[1].slice(1, -1)}</code>);
    else nodes.push(<strong key={`${keyPrefix}b${k++}`}>{m[2].slice(2, -2)}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function StitchMarkdown({ content }: { content: string }) {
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
              <span className="w-7 text-right pr-3 select-none text-slate-600">{i + 1}</span>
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
        out.push(<p key={key}>{renderInline(para.join(' '), key)}</p>);
        para = [];
      }
    };
    const flushList = (key: string) => {
      if (listItems.length) {
        out.push(
          <ul key={key}>
            {listItems.map((li, i) => (
              <li key={i}>{renderInline(li, `${key}li${i}`)}</li>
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
                {renderInline(c, `${b}${i}${ci}`)}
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
            {renderInline(h[2], `${b}-${i}`)}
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
            {renderInline(line.slice(2), `${b}-${i}`)}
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

/* ── 工具调用：执行流程树（设计稿"极客轻量代码树"） ── */
function StitchToolCallsView({
  toolCalls,
  messages,
}: {
  toolCalls: { id: string; functionName: string; args?: string }[];
  messages: unknown[];
}) {
  if (!toolCalls.length) return null;
  const done = messages.some((m) => {
    const mm = m as { role?: string; toolCallId?: string };
    return mm.role === 'toolCallResult' && toolCalls.some((t) => t.id === mm.toolCallId);
  });
  return (
    <div className="rounded-xl bg-slate-50/70 border border-slate-200/70 p-3 space-y-2 text-[11px] shadow-2xs">
      <div className="flex items-center justify-between text-slate-600">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
          </span>
          <span className="font-semibold text-slate-800">{done ? '执行流程完成' : '执行中'}</span>
          <span className="text-slate-400 font-mono text-[10px]">({toolCalls.length} 个工具调用)</span>
        </div>
        <span className="text-[10px] text-slate-500 font-medium">工具链</span>
      </div>
      <div className="space-y-1.5 text-slate-600 pl-3 border-l-2 border-slate-200 mt-2">
        {toolCalls.map((tc) => (
          <div key={tc.id} className="flex items-center gap-2">
            <span className="text-slate-400 font-mono">↳</span>
            <span className="text-slate-500 shrink-0">调用工具:</span>
            <code className="font-mono text-slate-800 bg-white border border-slate-200/80 px-1.5 py-0.5 rounded text-[11px] shadow-2xs">
              {tc.functionName}
              {tc.args ? ` ${tc.args}` : ''}
            </code>
            {done ? <span className="text-emerald-600 font-medium text-[11px] shrink-0">✓ 已返回</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ── 会话上下文标签（磨砂微光） ── */
function ContextPill() {
  return (
    <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-slate-100/70 border border-slate-200/60 text-[11px] text-slate-500 shadow-2xs backdrop-blur-xs">
      <svg className="w-3.5 h-3.5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
      </svg>
      <span>
        上下文: <span className="text-slate-800 font-semibold">Cortex 多智能体</span> ·{' '}
        <span className="text-slate-600">协调 / 规划 / 分析</span> ·{' '}
        <span className="font-mono text-slate-500">qwen3.8-27b</span>
      </span>
    </div>
  );
}

interface StitchMessage {
  id: string;
  role: string;
  content: unknown;
  toolCalls?: { id: string; functionName: string; args?: string }[];
}

/* ── 消息视图 slot（替换 CopilotChat 默认 messageView） ── */
export const StitchMessageView = memo(function StitchMessageView({
  messages,
  isRunning,
}: {
  messages: StitchMessage[];
  isRunning: boolean;
}) {
  const label = '协调者';
  const lastAssistantIndex = [...messages].map((m) => m.role).lastIndexOf('assistant');

  return (
    <div className="max-w-3xl mx-auto px-8 py-6 space-y-6">
      <ContextPill />
      {messages.map((m, i) => {
        if (m.role === 'system') return null;
        const text = contentText(m.content);
        if (m.role === 'user') {
          return (
            <div key={m.id} className="group flex flex-row-reverse gap-3 text-xs leading-relaxed items-start">
              <div className="space-y-1 flex flex-col items-end max-w-xl">
                <span className="text-[10px] text-slate-400 font-mono">{fmtTime()}</span>
                <div className="bg-gradient-to-br from-blue-50/90 to-blue-100/60 border border-blue-200/70 text-slate-900 text-xs px-4 py-3 rounded-2xl rounded-tr-xs inline-block leading-relaxed shadow-sm shadow-blue-500/5 text-left backdrop-blur-xs">
                  {text}
                </div>
              </div>
            </div>
          );
        }
        if (m.role === 'assistant') {
          const isLast = i === lastAssistantIndex;
          const streaming = isRunning && isLast;
          return (
            <div key={m.id} className="flex gap-3.5 text-xs leading-relaxed pt-2">
              <div className="w-7 h-7 rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-md shadow-blue-500/20 ring-1 ring-white/40">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path d="M13 10V3L4 14h7v7l9-11h-7z" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
                </svg>
              </div>
              <div className="flex-1 space-y-4 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900 text-xs tracking-tight">{label}</span>
                  <span
                    className={`text-[10px] font-mono font-medium flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                      streaming ? 'text-blue-600 bg-blue-50 border-blue-200/60' : 'text-emerald-600 bg-emerald-50 border-emerald-200/60'
                    }`}
                  >
                    <span className={`w-1 h-1 rounded-full ${streaming ? 'bg-blue-500 animate-pulse' : 'bg-emerald-500'}`} />
                    {fmtTime()} · {streaming ? '生成中…' : '完成响应'}
                  </span>
                </div>
                {m.toolCalls ? <StitchToolCallsView toolCalls={m.toolCalls} messages={messages as unknown[]} /> : null}
                {text ? <StitchMarkdown content={text} /> : null}
                {streaming && !text && !m.toolCalls?.length ? (
                  <span className="inline-flex items-center gap-1.5 text-slate-400 text-xs font-mono">
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" /> 思考中
                  </span>
                ) : null}
              </div>
            </div>
          );
        }
        return null;
      })}
    </div>
  );
});
