import { useCallback, useMemo, useState } from 'react';
import {
  Zap,
  Search,
  Plus,
  FileText,
  Terminal,
  Database,
  Settings,
  Share2,
  Download,
  Folder,
  Moon,
  ChevronDown,
  ChevronRight,
  X,
  Box,
  Wrench,
} from 'lucide-react';
import { CopilotKit, CopilotChat, useConfigureSuggestions } from '@copilotkit/react-core/v2';
import type { CopilotChatLabels } from '@copilotkit/react-core/v2';
import { StitchMessageView } from '@/stitch-message-view';
import { StitchInputArea } from '@/stitch-input-area';
import './App.css';

/**
 * 严格按照 Stitch "Design Optimization Project" 实现（企业级智能体工作台 · 极简流式版），
 * 技术栈：shadcn/ui + Tailwind v4（开源、源码可复制）。
 * 聊天区通过 CopilotKit v2 slots 注入 Stitch 风格的消息流 / 输入框 / 建议，保留真实对话能力。
 */
const AGENTS = [
  {
    id: 'coordinatorAgent',
    label: '协调者',
    emoji: '🧭',
  },
] as const;

type AgentId = (typeof AGENTS)[number]['id'];

const MODEL_ID = 'qwen3.8-27b';

const ZH_LABELS: Partial<CopilotChatLabels> = {
  welcomeMessageText: '你好，今天想聊点什么？',
  chatDisclaimerText: 'AI 可能会出错，重要信息请自行核实。',
  chatScrollToBottomLabel: '滚动到底部',
};

/** 呼吸状态点 */
function LiveDot({ className = 'bg-emerald-500', ping = 'bg-emerald-400' }: { className?: string; ping?: string }) {
  return (
    <span className="relative flex h-2 w-2">
      <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${ping} opacity-75`} />
      <span className={`relative inline-flex rounded-full h-2 w-2 ${className}`} />
    </span>
  );
}

/* ── 左栏：会话历史（今天/昨天 分组 + 时间戳） ───────────────────── */
interface HistItem {
  title: string;
  agent: string;
  turns: number;
  time: string;
}
const INITIAL_HISTORY: Record<string, HistItem[]> = {
  coordinatorAgent: [
    { title: '查询 SKU A-1024 警戒库存', agent: '协调者', turns: 3, time: '14:32' },
    { title: '生成 11 月库存周报', agent: '协调者', turns: 5, time: '11:08' },
    { title: '调整安全阈值到 120', agent: '协调者', turns: 2, time: '09:45' },
  ],
};

function SessionSidebar({
  onNewChat,
  items,
}: {
  onNewChat: () => void;
  items: HistItem[];
}) {
  return (
    <aside className="w-60 bg-slate-50/40 border-r border-slate-200/70 flex flex-col shrink-0">
        {/* 新建会话 */}
        <div className="p-3 border-b border-slate-200/60">
          <button
            onClick={onNewChat}
            className="w-full h-10 bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-500 hover:to-blue-600 text-white rounded-xl flex items-center justify-between px-3.5 font-medium text-xs transition-all shadow-sm shadow-blue-600/20 active:scale-[0.98] group ring-1 ring-blue-500/30"
          >
            <div className="flex items-center gap-2">
              <Plus className="w-4 h-4 stroke-[2.5] text-white transition-transform group-hover:rotate-90 duration-300" />
              <span className="font-medium tracking-tight">新建对话</span>
            </div>
            <kbd className="text-[10px] bg-blue-700/60 group-hover:bg-blue-700 px-1.5 py-0.5 rounded text-blue-100 font-mono border border-blue-400/20">⌘N</kbd>
          </button>
        </div>

        {/* 会话历史 */}
        <div className="flex-1 overflow-y-auto px-2 py-3 space-y-4 text-xs">
          <div>
            <div className="px-3 py-1 text-[10px] font-bold text-slate-400 tracking-wider uppercase">今天</div>
            <div className="space-y-1 mt-1">
              {items.map((it, i) => (
                <div
                  key={`${it.title}-${i}`}
                  className={`group relative flex items-center justify-between px-3 py-2 rounded-xl cursor-pointer transition-all ${
                    i === 0
                      ? 'border border-blue-200/70 bg-white text-slate-900 shadow-sm shadow-blue-500/5'
                      : 'hover:bg-white hover:border-slate-200/70 border border-transparent text-slate-700 hover:shadow-2xs'
                  }`}
                >
                  {i === 0 && <div className="absolute left-0 top-2 bottom-2 w-1 bg-blue-600 rounded-r-full" />}
                  <div className="flex items-start gap-2.5 truncate pl-1">
                    <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 transition-colors ${i === 0 ? 'bg-blue-600 animate-pulse' : 'bg-slate-300 group-hover:bg-slate-400'}`} />
                    <div className="truncate">
                      <p className={`truncate text-xs ${i === 0 ? 'font-semibold text-slate-900' : 'font-normal text-slate-800 group-hover:text-slate-950'}`}>{it.title}</p>
                      <p className={`text-[11px] mt-0.5 ${i === 0 ? 'text-blue-600/80 font-medium' : 'text-slate-400'}`}>
                        {it.agent} · {it.turns} 轮{it.turns === 1 ? '交互' : ''}
                      </p>
                    </div>
                  </div>
                  <span className={`font-mono text-[10px] shrink-0 self-start mt-0.5 ${i === 0 ? 'text-blue-600 font-medium' : 'text-slate-400'}`}>{it.time}</span>
                </div>
              ))}
              {items.length === 0 && (
                <div className="px-3 py-2 text-[11px] text-slate-400">暂无会话，开始新的对话吧</div>
              )}
            </div>
          </div>
        </div>

        {/* 底部：企业账号 */}
        <div className="p-3 border-t border-slate-200/70 bg-white/70 flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-blue-100 to-indigo-100 text-blue-700 font-bold text-xs flex items-center justify-center shrink-0 border border-blue-200/60 shadow-2xs">
              侯
            </div>
            <div className="truncate">
              <p className="text-xs font-semibold text-slate-800 truncate leading-tight">houyj-dn-sy</p>
              <p className="text-[10px] text-emerald-600 font-medium mt-0.5 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block ring-2 ring-emerald-100" />
                企业版 · 已连接
              </p>
            </div>
          </div>
          <button className="text-slate-400 hover:text-slate-700 p-1.5 rounded-lg hover:bg-slate-100 transition-colors border border-transparent hover:border-slate-200/60" title="设置与选项">
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </aside>
  );
}

function nowStr() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── 中央聊天区：用 slots 注入 Stitch 样式 ───────────────────────── */
function StitchChat({
  agentId,
  reportUser,
}: {
  agentId: AgentId;
  reportUser: (text: string) => void;
}) {
  const active = AGENTS.find((a) => a.id === agentId)!;

  const suggestions = useMemo(
    () => [
      { title: '帮我调研一下本地大模型推理方案', message: '帮我调研一下本地大模型推理方案，对比主流框架并给出选型建议。' },
      { title: '算一下 17*23 等于多少', message: '算一下 17*23 等于多少？' },
    ],
    [agentId],
  );

  // v2 的建议走 hook 配置（按 agentId 切换，常驻显示）
  useConfigureSuggestions(
    {
      suggestions: suggestions.map((s) => ({ ...s, isLoading: false })),
      available: 'always',
    },
    [agentId],
  );

  // 输入区：把真实 slot props 与"上报会话"能力合成
  const inputSlot = useCallback(
    (props: Record<string, unknown>) => (
      <StitchInputArea {...(props as object)} reporter={{ reportUser }} />
    ),
    [reportUser],
  );

  return (
    <main className="flex-1 bg-white flex flex-col overflow-hidden min-w-0">
      {/* 对话顶栏元数据条 */}
      <div className="h-12 px-6 border-b border-slate-200/70 flex items-center justify-between shrink-0 bg-white">
        <div className="flex items-center gap-3">
          <div className="w-6 h-6 rounded bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
            <Box className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold text-slate-900">{active.label}</h2>
            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-600 font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              在线
            </span>
            <span className="text-slate-300">·</span>
            <span className="text-[11px] text-slate-400 font-mono">{MODEL_ID}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500 flex items-center gap-1.5 py-1 px-2 rounded hover:bg-slate-50">
            <Wrench className="w-3.5 h-3.5 text-slate-400" />
            <span>3 工具已挂载</span>
          </span>
          <div className="h-3 w-px bg-slate-200" />
          <button className="p-1.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors" title="分享">
            <Share2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 消息流 + 建议 + 输入区（CopilotKit slots） */}
      <div className="flex-1 flex flex-col min-h-0">
        <CopilotChat
          agentId={agentId}
          labels={ZH_LABELS}
          messageView={StitchMessageView as any}
          input={inputSlot as any}
          welcomeScreen={false}
          suggestionView={((props: {
            suggestions: { title: string; message: string }[];
            onSelectSuggestion?: (s: { title: string; message: string }, i: number) => void;
          }) => (
            <div className="max-w-3xl w-full mx-auto px-8 flex flex-wrap gap-2">
              {props.suggestions.map((s, i) => (
                <button
                  key={i}
                  onClick={() => props.onSelectSuggestion?.(s, i)}
                  className="px-3.5 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 font-medium text-xs border border-blue-200/80 transition-all shadow-2xs hover:shadow-xs active:scale-[0.98]"
                >
                  {s.title}
                </button>
              ))}
            </div>
          )) as any}
          children={({ messageView, input, suggestionView }) => (
            <div className="flex-1 flex flex-col min-h-0">
              <div className="flex-1 overflow-hidden min-h-0">
                {messageView}
                <div className="px-8 pb-2">{suggestionView}</div>
              </div>
              {input}
            </div>
          )}
        />
      </div>
    </main>
  );
}

/* ── 右栏：文件工作区（目录树 + 深色代码预览） ───────────────────── */
function WorkspacePanel() {
  const [tab, setTab] = useState<'files' | 'terminal'>('files');
  const [openReports, setOpenReports] = useState(true);

  const csvLines = [
    { n: 1, text: '# SKU 库存快照 · 2026-11-12 14:32', cls: 'text-slate-400 italic' },
    { n: 2, text: 'sku,warehouse,qty,threshold', cls: 'text-slate-600 font-semibold' },
    { n: 3, text: 'A-1024,华东仓,82,100', cls: 'text-slate-700' },
    { n: 4, text: 'A-1024,华南仓,31,100', cls: 'text-slate-700', warn: true },
    { n: 5, text: 'A-1024,华北仓,15,100', cls: 'text-rose-700', alert: true },
    { n: 6, text: 'B-2048,华东仓,210,150', cls: 'text-slate-700' },
    { n: 7, text: 'B-2048,西南仓,44,150', cls: 'text-slate-700' },
    { n: 8, text: 'C-4096,华南仓,56,80', cls: 'text-slate-700' },
    { n: 9, text: '... 共 12 条记录', cls: 'text-slate-400' },
  ];

  return (
    <aside className="w-96 bg-white flex flex-col shrink-0 overflow-hidden border-l border-slate-200/70" data-purpose="workspace-panel">
      {/* 分段标签头 */}
      <div className="h-12 px-3 flex items-center justify-between bg-slate-50/60 border-b border-slate-200/70 shrink-0">
        <div className="flex items-center gap-1 p-0.5 bg-slate-200/50 rounded-lg text-xs font-medium text-slate-600">
          <button
            onClick={() => setTab('files')}
            className={`px-2.5 py-1 rounded-md flex items-center gap-1.5 transition-colors ${tab === 'files' ? 'bg-white text-blue-600 font-semibold shadow-2xs' : 'hover:text-slate-800'}`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>文件</span>
          </button>
          <button
            onClick={() => setTab('terminal')}
            className={`px-2.5 py-1 rounded-md flex items-center gap-1.5 transition-colors ${tab === 'terminal' ? 'bg-white text-blue-600 font-semibold shadow-2xs' : 'hover:text-slate-800'}`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>终端</span>
          </button>
        </div>
        <button className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-200/50 transition-colors">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {tab === 'files' ? (
        <>
          {/* 文件目录树 */}
          <div className="p-3 bg-white border-b border-slate-200/60 shrink-0">
            <div className="flex items-center justify-between text-xs text-slate-500 mb-2 font-medium px-1">
              <div className="flex items-center gap-1.5">
                <Folder className="w-3.5 h-3.5 text-blue-500" fill="#dbeafe" />
                <span className="text-slate-800 font-semibold text-xs tracking-tight">workspace</span>
              </div>
              <span className="text-[10px] text-slate-400 font-mono bg-slate-100 px-1.5 py-0.2 rounded-full">3 个文件</span>
            </div>
            <div className="space-y-0.5 text-xs">
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-blue-50/80 text-blue-700 font-medium cursor-pointer border border-blue-200/60 shadow-2xs">
                <div className="flex items-center gap-2 truncate">
                  <FileText className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                  <span className="truncate font-medium">inventory.csv</span>
                </div>
                <span className="font-mono text-[10px] text-blue-500 font-semibold">1.2KB</span>
              </div>
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-slate-50 text-slate-600 cursor-pointer transition-colors">
                <div className="flex items-center gap-2 truncate">
                  <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">policy.md</span>
                </div>
                <span className="font-mono text-[10px] text-slate-400">3.4KB</span>
              </div>
              <div className="pl-1">
                <button onClick={() => setOpenReports((v) => !v)} className="flex items-center gap-1.5 py-1 px-1 text-slate-600 font-medium cursor-pointer hover:text-slate-900 transition-colors w-full">
                  {openReports ? <ChevronDown className="w-3 h-3 text-slate-400" /> : <ChevronRight className="w-3 h-3 text-slate-400" />}
                  <span>reports</span>
                </button>
                {openReports && (
                  <div className="pl-5 flex items-center justify-between py-1 px-2 text-slate-600 hover:text-slate-900 rounded-md hover:bg-slate-50 cursor-pointer transition-colors">
                    <span className="truncate text-[11px] font-mono">2026-11-12.md</span>
                    <span className="font-mono text-[10px] text-slate-400">8.1KB</span>
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* 代码预览（浅色极简，与企业主题一致） */}
          <div className="flex-1 flex flex-col min-h-0 bg-slate-50/60">
            <div className="px-3 py-2 bg-white border-b border-slate-200/80 flex items-center justify-between text-xs shrink-0">
              <div className="flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 ring-2 ring-emerald-100" />
                <span className="font-mono text-slate-800 text-[11px] font-semibold tracking-tight">inventory.csv</span>
                <span className="text-[10px] text-slate-500 bg-slate-100 border border-slate-200/60 px-1.5 py-0.2 rounded font-mono">agent 写入</span>
              </div>
              <button className="text-slate-500 hover:text-slate-800 px-2 py-0.5 rounded hover:bg-slate-100 text-[10px] flex items-center gap-1.5 font-medium transition-colors">
                <Download className="w-3 h-3" />
                下载
              </button>
            </div>
            <div className="flex-1 overflow-auto font-mono text-[11px] leading-5 p-2.5 select-text">
              {csvLines.map((l) => (
                <div
                  key={l.n}
                  className={
                    l.alert
                      ? 'flex bg-rose-50/80 border-l-2 border-rose-400 rounded-r px-1.5 py-0.2 my-0.5'
                      : l.warn
                        ? 'flex bg-amber-50/70 border-l-2 border-amber-300 rounded-r px-1.5 py-0.2'
                        : 'flex hover:bg-white px-1.5 py-0.2 rounded'
                  }
                >
                  <span
                    className={`w-6 text-right pr-3 select-none font-mono shrink-0 ${
                      l.alert ? 'text-rose-400 font-medium' : 'text-slate-400'
                    }`}
                  >
                    {l.n}
                  </span>
                  <span className={l.alert ? 'text-rose-700' : l.cls}>
                    {l.alert ? (
                      <>
                        A-1024,华北仓,
                        <span className="font-bold underline decoration-rose-300 underline-offset-2">15</span>,100
                        <span className="text-[10px] text-rose-600 bg-white border border-rose-200/70 px-1.5 py-0.2 rounded ml-2 font-sans font-medium">
                          低于安全阈值
                        </span>
                      </>
                    ) : l.warn ? (
                      <>
                        A-1024,华南仓,
                        <span className="text-amber-600 font-medium">31</span>,100
                      </>
                    ) : (
                      l.text
                    )}
                  </span>
                </div>
              ))}
            </div>
            <div className="px-3 py-1.5 bg-white border-t border-slate-200/80 flex items-center justify-between text-[10px] text-slate-500 font-mono shrink-0">
              <span className="flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500" /> UTF-8 · CSV · 校验通过
              </span>
              <span className="text-emerald-600 font-medium flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" /> Agent 已锁定写入
              </span>
            </div>
          </div>
        </>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 bg-[#0b1324] text-slate-200">
          <div className="px-3 py-2 bg-[#080d1a] border-b border-slate-800 flex items-center gap-2 text-xs shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 ring-2 ring-emerald-400/20" />
            <span className="font-mono text-slate-200 text-[11px] font-semibold">bash</span>
            <span className="text-[10px] text-slate-400">· 本地</span>
          </div>
          <div className="flex-1 overflow-auto font-mono text-[11px] leading-5 p-3 select-text">
            <div className="text-slate-400">$ curl -s http://192.168.0.6:8000/v1/models</div>
            <div className="text-slate-300">{"{ \"data\": [ { \"id\": \"qwen3.8-27b\" } ] }"}</div>
            <div className="text-emerald-400 mt-2">✓ 模型服务已连接</div>
            <div className="text-slate-400 mt-3">$ curl -s http://localhost:4111/health</div>
            <div className="text-slate-300">{"{ \"success\": true }"}</div>
            <div className="text-emerald-400 mt-1">✓ Mastra 运行中 (0.0.0.0:4111)</div>
            <div className="text-slate-500 mt-3">
              <span className="animate-pulse">▍</span>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

/* ── 主组件 ──────────────────────────────────────────────────────── */
export default function App() {
  const agentId: AgentId = 'coordinatorAgent';
  const [sessionKey, setSessionKey] = useState(0);
  const [history, setHistory] = useState<Record<string, HistItem[]>>(INITIAL_HISTORY);
  const active = AGENTS.find((a) => a.id === agentId)!;

  // 用户发消息 → 左栏"最近会话"置顶新条目
  const reportUser = useCallback(
    (text: string) => {
      setHistory((h) => {
        const next = { ...h };
        const list = next[agentId] ? [...next[agentId]] : [];
        list.unshift({
          title: text.length > 18 ? text.slice(0, 18) + '…' : text,
          agent: active.label,
          turns: 1,
          time: nowStr(),
        });
        next[agentId] = list.slice(0, 6);
        return next;
      });
    },
    [agentId, active.label],
  );

  return (
    // sessionKey 变化时整个 provider 重新挂载 → 开启全新会话
    <CopilotKit key={sessionKey} runtimeUrl="/copilotkit" agent={agentId}>
      <div className="h-full flex flex-col overflow-hidden text-slate-800 bg-white select-none">
        {/* ── 全局顶栏 ─────────────────────────────────────────── */}
        <header className="h-16 border-b border-slate-200/60 bg-white/90 backdrop-blur-md px-6 flex items-center justify-between z-20 shrink-0">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2.5 group cursor-pointer">
              <div className="h-8 w-8 rounded-xl bg-gradient-to-tr from-blue-600 via-blue-500 to-sky-400 flex items-center justify-center text-white shadow-md shadow-blue-500/20 ring-1 ring-white/30 transition-transform group-hover:scale-105 duration-200">
                <Zap className="w-4 h-4" />
              </div>
              <span className="font-bold text-slate-900 tracking-tight text-sm flex items-center gap-1.5">
                Agent 平台
                <span className="px-1.5 py-0.2 text-[9px] font-semibold text-blue-600 bg-blue-50 border border-blue-200/60 rounded font-mono">PRO</span>
              </span>
            </div>
            <div className="h-4 w-px bg-slate-200/80" />
            {/* 智能体切换 + 会话编号 */}
            <div className="flex items-center gap-2 text-xs text-slate-600 font-medium">
              <button className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-50/80 hover:bg-slate-100 text-slate-700 transition-all border border-slate-200/60 shadow-2xs hover:shadow-xs hover:border-slate-300/80">
                <LiveDot className="bg-blue-600" ping="bg-blue-400" />
                <span className="font-medium text-slate-800 tracking-tight">{active.emoji} {active.label}</span>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              </button>
              <span className="text-slate-300">/</span>
              <span className="font-mono text-slate-600 bg-slate-50/70 border border-slate-200/60 px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight shadow-2xs">
                会话 #{String(sessionKey).padStart(4, '0')}
              </span>
            </div>
          </div>

          {/* 中间：全局搜索 */}
          <div className="w-1/3 max-w-md relative hidden md:block">
            <div className="relative flex items-center group">
              <Search className="w-4 h-4 text-slate-400 group-focus-within:text-blue-500 absolute left-3.5 pointer-events-none transition-colors" />
              <input
                className="w-full pl-9 pr-12 py-2 bg-slate-50/70 hover:bg-slate-100/70 focus:bg-white text-xs border border-slate-200/70 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all text-slate-700 placeholder-slate-400 shadow-2xs"
                placeholder="搜索 Agent、会话、文件、函数..."
                type="text"
                readOnly
              />
              <kbd className="absolute right-2.5 px-1.5 py-0.5 text-[10px] font-mono font-medium text-slate-400 bg-white border border-slate-200/80 rounded-md shadow-2xs">⌘K</kbd>
            </div>
          </div>

          {/* 右侧：模型状态 + 主题 + 用户 */}
          <div className="flex items-center gap-3.5">
            <div className="hidden xl:flex items-center gap-2 px-3 py-1.5 rounded-full text-xs text-slate-600 bg-slate-50/80 border border-slate-200/60 shadow-2xs">
              <span className="inline-flex items-center gap-1.5">
                <LiveDot />
                <span className="font-mono text-slate-700 font-semibold text-[11px]">{MODEL_ID}</span>
              </span>
              <span className="text-slate-300">·</span>
              <span className="text-slate-500 text-[11px]">
                延迟 <span className="font-mono text-emerald-600 font-semibold">320ms</span>
              </span>
            </div>
            <button className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:text-slate-700 hover:bg-slate-100 transition-all border border-transparent hover:border-slate-200/60 shadow-2xs" title="切换外观模式">
              <Moon className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 pl-1">
              <div className="relative cursor-pointer group">
                <div className="w-8 h-8 rounded-full bg-gradient-to-br from-blue-600 to-indigo-600 flex items-center justify-center text-white font-medium text-xs shadow-sm ring-2 ring-blue-100 transition-transform group-hover:scale-105">
                  侯
                </div>
                <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 border-2 border-white ring-1 ring-emerald-500/20" />
              </div>
            </div>
          </div>
        </header>

        {/* ── 主体三栏 ─────────────────────────────────────────── */}
        <div className="flex-1 flex overflow-hidden divide-x divide-slate-200/80">
          <SessionSidebar
            onNewChat={() => {
              setHistory((h) => ({ ...h, [agentId]: [] }));
              setSessionKey((k) => k + 1);
            }}
            items={history[agentId] ?? []}
          />
          <StitchChat agentId={agentId} reportUser={reportUser} />
          <WorkspacePanel />
        </div>

        {/* ── 底部遥测状态条 ────────────────────────────────────── */}
        <footer className="h-9 bg-white/90 backdrop-blur-md border-t border-slate-200/60 px-6 flex items-center justify-between text-xs text-slate-500 shrink-0 z-10">
          <div className="flex items-center gap-5">
            <div className="flex items-center gap-2">
              <LiveDot />
              <span className="text-slate-700 font-semibold text-xs">已连接</span>
              <span className="font-mono text-slate-400 text-[11px]">192.168.0.6:8000</span>
            </div>
            <div className="h-3 w-px bg-slate-200/80" />
            <div className="flex items-center gap-2">
              <Database className="w-3.5 h-3.5 text-blue-500" />
              <span className="text-slate-600">
                向量库 <strong className="font-mono text-slate-800 font-semibold">pgvector</strong>
              </span>
              <span className="font-mono text-slate-400 text-[11px]">· 1,284 chunks</span>
            </div>
          </div>
          <div className="flex items-center gap-3 font-mono text-[11px]">
            <span className="text-slate-500">
              本轮 <strong className="text-slate-700 font-semibold">1,842</strong> tokens
            </span>
            <span className="text-slate-300">·</span>
            <span className="text-slate-500">
              延迟 <strong className="text-emerald-600 font-semibold">320ms</strong>
            </span>
            <span className="text-slate-300">·</span>
            <span className="text-slate-500">
              GPU Load <strong className="text-slate-700 font-semibold">42%</strong>
            </span>
          </div>
        </footer>
      </div>
    </CopilotKit>
  );
}
