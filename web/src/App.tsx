import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Zap,
  Plus,
  Search,
  PanelLeftClose,
  PanelLeft,
  PanelRightOpen,
  PanelRightClose,
  Bell,
  ChevronDown,
  ChevronUp,
  Copy,
  Moon,
  Sun,
  LogOut,
  X,
  Loader2,
  Puzzle,
  Library,
  Settings2,
  Trash2,
  Palette,
  Bot,
  ShieldCheck,
  Activity,
} from 'lucide-react';
import { CopilotKit, CopilotChat, useAgent } from '@copilotkit/react-core/v2';
import type { CopilotChatLabels } from '@copilotkit/react-core/v2';
import { ChatMessageView, type ChatMessage } from '@/chat-message-view';
import { ChatInputArea, type InputApi } from '@/chat-input-area';
import { useDismiss } from '@/use-dismiss';
import { copyText } from '@/copy-text';
import { useAuth } from '@/use-auth';
import { AuthScreen } from '@/auth-screen';
import { WorkspaceTabs } from '@/workspace-panel';
import './App.css';

/**
 * Cortex 智能体工作台 · Stitch「Cortex Modern Tech」设计系统。
 * 设计稿来源：docs/stitch_cortex_ai_agent_workspace/（4 屏 + design system md）。
 *
 * 关键结构（对照设计稿 1440×900 三列）：
 *  - 左栏 270px（surface-2）：品牌 / 新建对话主按钮 / 导航组 / 最近会话(双行) / 用户卡。
 *  - 中间（surface）：48px 轻量顶栏（标题 + 状态徽章 + 搜索/消息中心/面板开关），
 *    欢迎页（徽标 + 大标题 + composer + 2×2 建议卡）或会话消息流；
 *    消息区 CopilotKit provider 按 threadId 重挂载（每会话独立 agent，历史由 /connect 回放）。
 *  - 右栏 440–480px（surface-2）：tab 组（工作空间/终端/文件标签）+ 内容 + 状态条。
 *  - 系统设置：中间列可切换的整页视图（设计稿第 4 屏）。
 *
 * 配色/字阶/圆角/动效 token 全部在 index.css（--primary / --surface-N / --ink* / --line*）。
 */
const AGENTS = [
  {
    id: 'coordinatorAgent',
    label: 'Cortex',
  },
] as const;

type AgentId = (typeof AGENTS)[number]['id'];

const ZH_LABELS: Partial<CopilotChatLabels> = {
  welcomeMessageText: '你好，今天想聊点什么？',
  chatDisclaimerText: 'AI 可能会出错，重要信息请自行核实。',
  chatScrollToBottomLabel: '滚动到底部',
};

/* ── 侧栏 ───────────────────────────────────────────────────────── */
/** 一条会话 = 一个 CopilotKit threadId（后端按 threadId 持久化并回放历史）。 */
interface HistItem {
  threadId: string;
  title: string;
  time: string;
  /** 登记日期 YYYY-MM-DD（用于「今天/昨天」显示；旧数据可缺省） */
  date?: string;
}

/** 会话列表按用户持久化到 localStorage，刷新/重进不丢左侧「最近」。 */
const threadsStorageKey = (userId: string) => `cortex.threads.${userId}`;
function loadStoredThreads(userId: string): HistItem[] {
  try {
    const raw = localStorage.getItem(threadsStorageKey(userId));
    if (!raw) return [];
    const arr = JSON.parse(raw) as HistItem[];
    return Array.isArray(arr)
      ? arr.filter((x) => x && typeof x.threadId === 'string' && typeof x.title === 'string')
      : [];
  } catch {
    return [];
  }
}
function saveStoredThreads(userId: string, items: HistItem[]) {
  try {
    localStorage.setItem(threadsStorageKey(userId), JSON.stringify(items));
  } catch {
    /* 存储满/隐私模式：忽略 */
  }
}

function newThreadId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `t${Date.now()}${Math.random().toString(36).slice(2, 10)}`;
  }
}

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** 侧栏会话副标题：Cortex · 今天/昨天/日期 */
function sessionSubline(date?: string): string {
  if (!date) return 'Cortex';
  const today = todayStr();
  if (date === today) return 'Cortex · 今天';
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const yesterday = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
  if (date === yesterday) return 'Cortex · 昨天';
  const [, m, d] = date.split('-');
  return `Cortex · ${m}-${d}`;
}

type NavItem = { label: string; icon: ReactNode; action?: 'todo' };
const NAV: NavItem[] = [
  { label: '专家·技能·连接器', icon: <Puzzle className="w-[18px] h-[18px]" />, action: 'todo' },
  { label: '工作区资料库', icon: <Library className="w-[18px] h-[18px]" />, action: 'todo' },
];

/* 消息中心占位通知（TODO(backend)：接真实通知） */
const NOTIFS = [
  { id: 'n1', title: '积分到账 +500', time: '2 小时前', read: false },
  { id: 'n2', title: '模型更新：qwen3.8-27b 上线', time: '昨天', read: false },
  { id: 'n3', title: '欢迎使用 Cortex 多智能体平台', time: '3 天前', read: true },
];

function SessionSidebar({
  onNewChat,
  onOpenSettings,
  items,
  activeThreadId,
  onSelect,
  onDelete,
  onClearAll,
  collapsed,
  onToggleCollapsed,
  user,
  onLogout,
}: {
  onNewChat: () => void;
  onOpenSettings: () => void;
  items: HistItem[];
  /** 当前活动会话 threadId（null = 新会话，无高亮项） */
  activeThreadId: string | null;
  onSelect: (threadId: string) => void;
  /** 删除单个会话 */
  onDelete: (threadId: string) => void;
  /** 清空全部会话 */
  onClearAll: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  user: { id: string; name: string } | null;
  onLogout: () => void;
}) {
  const [acctOpen, setAcctOpen] = useState(false);
  const acctBox = useDismiss(acctOpen, () => setAcctOpen(false));

  const iconBtn =
    'h-8 w-8 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors';

  return (
    <aside
      className={`bg-surface-2 border-r border-line-soft flex flex-col shrink-0 transition-[width] duration-200 ${
        collapsed ? 'w-14' : 'w-[270px]'
      }`}
    >
      {/* 顶行：品牌 + 收起 */}
      <div className={`flex items-center gap-2 shrink-0 ${collapsed ? 'h-[52px] px-2 justify-center' : 'px-3.5 pt-3.5'}`}>
        {collapsed ? (
          <div className="h-7 w-7 rounded-lg bg-primary text-primary-fg flex items-center justify-center shrink-0" title="Cortex">
            <Zap className="w-3.5 h-3.5" fill="currentColor" />
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="h-7 w-7 rounded-lg bg-primary text-primary-fg flex items-center justify-center shrink-0">
                <Zap className="w-3.5 h-3.5" fill="currentColor" />
              </div>
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="font-display text-[15px] font-bold tracking-tight text-ink truncate">Cortex</span>
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-primary-soft text-primary-soft-fg shrink-0">
                  beta
                </span>
              </div>
            </div>
            <button className={`${iconBtn} ml-auto`} onClick={onToggleCollapsed} title="收起侧栏">
              <PanelLeftClose className="w-[18px] h-[18px]" />
            </button>
          </>
        )}
      </div>

      {/* 收起态：仅图标 */}
      {collapsed ? (
        <div className="px-2 py-2 space-y-1">
          <button className={`${iconBtn} mx-auto`} onClick={onNewChat} title="新建对话">
            <Plus className="w-[18px] h-[18px]" />
          </button>
          <div className="h-px bg-line-soft my-1" />
          <button className={`${iconBtn} mx-auto`} onClick={onToggleCollapsed} title="展开侧栏">
            <PanelLeft className="w-[18px] h-[18px]" />
          </button>
        </div>
      ) : (
        <>
          {/* 导航组（新建对话 + 菜单项，间距统一 gap-0.5，整组距 header 留 10px） */}
          <nav className="px-2 pt-2.5 pb-2 flex flex-col gap-0.5 shrink-0">
            <button
              onClick={onNewChat}
              className="w-full flex items-center gap-2.5 px-2.5 h-8 rounded-lg text-[13px] font-medium text-ink-soft hover:text-ink hover:bg-surface-3/60 transition-colors"
            >
              <Plus className="w-[18px] h-[18px]" />
              <span>新建对话</span>
            </button>
            {NAV.map((n) => (
              <button
                key={n.label}
                title={n.action === 'todo' ? 'TODO(backend)' : n.label}
                className="w-full flex items-center gap-2.5 px-2.5 h-8 rounded-lg text-[13px] font-medium text-ink-soft hover:text-ink hover:bg-surface-3/60 transition-colors"
              >
                {n.icon}
                <span className="truncate">{n.label}</span>
                {n.action === 'todo' && (
                  <span className="ml-auto text-[10px] text-ink-faint font-mono shrink-0">TODO</span>
                )}
              </button>
            ))}
          </nav>

          {/* 最近会话（双行：标题+时间 / Cortex·今天） */}
          <div className="flex-1 overflow-y-auto px-3.5 pt-3 pb-2">
            <div className="flex items-center justify-between px-2.5 mb-1.5">
              <span className="text-[11px] font-medium text-ink-soft">
                最近对话
                {items.length > 0 && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-surface-3 text-ink-soft text-[10px]">
                    {items.length}
                  </span>
                )}
              </span>
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  title="清空全部对话"
                  className="h-5 w-5 rounded flex items-center justify-center text-ink-faint hover:text-err hover:bg-err/10 transition-colors"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="flex flex-col gap-1">
              {items.map((it) => {
                const isActive = it.threadId === activeThreadId;
                return (
                  <div
                    key={it.threadId}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelect(it.threadId)}
                    onKeyDown={(e) => e.key === 'Enter' && onSelect(it.threadId)}
                    className={`group w-full flex flex-col gap-0.5 px-2.5 py-2 rounded-lg text-left cursor-pointer transition-colors ${
                      isActive
                        ? 'bg-surface border border-line-soft'
                        : 'hover:bg-surface-3/60 border border-transparent'
                    }`}
                  >
                    <div className="flex items-center justify-between min-w-0">
                      <span
                        className={`text-[12px] font-semibold truncate ${
                          isActive ? 'text-primary' : 'text-ink'
                        }`}
                      >
                        {it.title}
                      </span>
                      <span className="relative shrink-0 ml-2">
                        {/* 删除：与时间同位置叠放，hover 时交叉淡入淡出，右缘与清空按钮对齐 */}
                        <button
                          type="button"
                          title="删除对话"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDelete(it.threadId);
                          }}
                          className="absolute right-0 top-1/2 -translate-y-1/2 h-5 w-5 rounded flex items-center justify-center text-ink-faint hover:text-err hover:bg-err/10 transition-all opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-events-none group-hover:pointer-events-auto"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                        <span
                          className={`block text-[10px] transition-opacity group-hover:opacity-0 ${
                            isActive ? 'text-primary' : 'text-ink-faint'
                          }`}
                        >
                          {it.time}
                        </span>
                      </span>
                    </div>
                    <span className="text-[11px] text-ink-soft truncate">{sessionSubline(it.date)}</span>
                  </div>
                );
              })}
              {items.length === 0 && (
                <div className="px-2.5 py-2 text-[13px] text-ink-soft">暂无会话，开始新的对话吧</div>
              )}
            </div>
          </div>

          {/* 底部：用户卡（hover 展开菜单：复制用户 ID / 深色模式 / 退出登录） */}
          <div className="p-3 border-t border-line-soft bg-surface/50 shrink-0" ref={acctBox}>
            <button
              onClick={() => setAcctOpen((v) => !v)}
              className="w-full flex items-center gap-2.5 p-1.5 rounded-lg hover:bg-surface-3 transition-colors text-left"
            >
              <div className="w-8 h-8 rounded-full bg-primary text-primary-fg flex items-center justify-center text-[12px] font-semibold ring-2 ring-primary-soft shrink-0">
                {(user?.name ?? '?').slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-semibold text-ink leading-tight truncate">{user?.name ?? '未登录'}</p>
                <p className="text-[10px] text-ink-soft leading-tight truncate">{user?.id ?? ''}</p>
              </div>
              <ChevronDown
                className={`w-[18px] h-[18px] text-ink-soft transition-transform shrink-0 ${
                  acctOpen ? 'rotate-180' : ''
                }`}
              />
            </button>
            {acctOpen && (
              <div className="absolute bottom-14 left-0 w-44 flex flex-col bg-surface border border-line-soft rounded-xl p-1 shadow-lg z-30">
                <button
                  type="button"
                  onClick={() => {
                    setAcctOpen(false);
                    onOpenSettings();
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-[13px] text-ink hover:bg-surface-3 transition-colors"
                >
                  <Settings2 className="w-4 h-4 text-ink-soft" /> 系统设置
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void copyText(user?.id ?? '');
                    setAcctOpen(false);
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-[13px] text-ink hover:bg-surface-3 transition-colors"
                >
                  <Copy className="w-4 h-4 text-ink-soft" /> 复制用户 ID
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAcctOpen(false);
                    onLogout();
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-[13px] text-err hover:bg-err/10 transition-colors"
                >
                  <LogOut className="w-4 h-4" /> 退出登录
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </aside>
  );
}

function nowStr() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── 会话页轻量顶栏（设计稿：48px，标题 + 状态徽章 + 右侧图标） ── */
/** 顶栏状态徽章接真实运行态：provider 内 useAgent 取 isRunning */
function RunStateBadge({ agentId }: { agentId: AgentId }) {
  const { agent, isReady } = useAgent({ agentId });
  const running = isReady && agent?.isRunning === true;
  if (running) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary-soft text-primary-soft-fg">
        <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
        处理中
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-surface-3 text-ink-soft">
      <span className="w-1.5 h-1.5 rounded-full bg-ok" />
      就绪
    </span>
  );
}

function ConversationTopBar({
  title,
  agentId,
  searchOpen,
  searchQuery,
  searchCount,
  onToggleSearch,
  onSearchQuery,
  panelOpen,
  onTogglePanel,
}: {
  title: string;
  agentId: AgentId;
  searchOpen: boolean;
  searchQuery: string;
  searchCount: number;
  onToggleSearch: () => void;
  onSearchQuery: (q: string) => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
}) {
  const btn =
    'h-8 w-8 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors';
  const icon = 'w-[18px] h-[18px]';
  const [notifOpen, setNotifOpen] = useState(false);
  const notifBox = useDismiss(notifOpen, () => setNotifOpen(false));

  return (
    <header className="h-12 border-b border-line-soft bg-surface px-5 flex items-center justify-between shrink-0 z-10">
      <div className="flex items-center gap-3 min-w-0">
        <span className="font-display text-[16px] font-semibold text-ink truncate">{title}</span>
        <RunStateBadge agentId={agentId} />
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button className={btn} title="对话内搜索" onClick={onToggleSearch}>
          <Search className={icon} />
        </button>
        <div className="relative" ref={notifBox}>
          <button className={btn} title="消息中心" onClick={() => setNotifOpen((v) => !v)}>
            <Bell className={icon} />
          </button>
          {notifOpen && (
            <div className="absolute right-0 top-10 w-80 rounded-xl border border-line-soft bg-surface shadow-[0_12px_32px_rgba(15,23,42,0.12)] z-30">
              <div className="px-3.5 py-2.5 border-b border-line-soft flex items-center justify-between">
                <span className="text-[13px] font-semibold text-ink">消息中心</span>
                <span className="text-[10px] text-ink-faint font-mono">TODO(backend)</span>
              </div>
              <div className="max-h-72 overflow-y-auto p-1.5">
                {NOTIFS.map((n) => (
                  <div key={n.id} className={`flex items-start gap-2.5 px-2.5 py-2 rounded-lg ${n.read ? '' : 'bg-surface-2'}`}>
                    <span className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${n.read ? 'bg-ink/20' : 'bg-err'}`} />
                    <div className="min-w-0">
                      <p className="text-[13px] text-ink leading-snug">{n.title}</p>
                      <p className="text-[11px] text-ink-soft mt-0.5">{n.time}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="h-4 w-px bg-line-soft mx-1" />
        <button
          className={btn}
          title={panelOpen ? '收起工作区面板' : '打开工作区面板'}
          onClick={onTogglePanel}
        >
          {panelOpen ? <PanelRightClose className={icon} /> : <PanelRightOpen className={icon} />}
        </button>
      </div>

      {/* 对话内搜索浮层 */}
      {searchOpen && (
        <div className="absolute right-5 top-[52px] z-50 w-72 rounded-xl border border-line-soft bg-surface shadow-[0_12px_32px_rgba(15,23,42,0.14)] p-2.5 flex flex-col gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-faint" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => onSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && onToggleSearch()}
              placeholder="在对话中搜索"
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-surface-2 border-0 text-[13px] text-ink outline-none placeholder:text-ink-faint"
            />
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[12px] text-ink-soft min-w-[54px]">
              {searchQuery ? `${searchCount} 处匹配` : '输入关键词'}
            </span>
            <div className="ml-auto flex items-center gap-0.5">
              <button
                className="h-7 w-7 rounded-md hover:bg-surface-3 flex items-center justify-center text-ink-soft"
                title="上一个"
                onClick={() => document.querySelectorAll('.chat-mark')[Math.max(0, searchCount - 1)]?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                <ChevronUp className="w-4 h-4" />
              </button>
              <button
                className="h-7 w-7 rounded-md hover:bg-surface-3 flex items-center justify-center text-ink-soft"
                title="下一个"
                onClick={() => document.querySelector('.chat-mark')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                <ChevronDown className="w-4 h-4" />
              </button>
              <button className="h-7 w-7 rounded-md hover:bg-surface-3 flex items-center justify-center text-ink-soft" title="关闭" onClick={onToggleSearch}>
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}

/* ── 中央聊天区 ───────────────────────────────────────────────────── */
function ChatArea({
  agentId,
  reportUser,
  sessionTitle,
  onToggleRail,
  railOpen,
  threadId,
}: {
  agentId: AgentId;
  reportUser: (text: string) => void;
  sessionTitle: string;
  onToggleRail: () => void;
  railOpen: boolean;
  /** 当前会话的 CopilotKit 线程 id；切换会话即切换此值 */
  threadId: string;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCount, setSearchCount] = useState(0);
  /** 输入区能力（建议卡片点击 → 填入 composer） */
  const inputApi = useRef<InputApi | null>(null);

  const inputSlot = useCallback(
    (props: Record<string, unknown>) => (
      <ChatInputArea
        {...(props as object)}
        reporter={{ reportUser }}
        frameClassName="max-w-[760px] mx-auto"
        onApi={(api) => (inputApi.current = api)}
      />
    ),
    [reportUser],
  );

  const messageView = useCallback(
    (props: unknown) => (
      <ChatMessageView
        {...(props as { messages: ChatMessage[]; searchQuery?: string; isRunning?: boolean })}
        searchQuery={searchOpen ? searchQuery : ''}
        onSubmitAnswer={(text) => inputApi.current?.submit(text)}
        agentId={agentId}
      />
    ),
    [searchOpen, searchQuery, agentId],
  );
  useEffect(() => {
    if (!searchOpen || !searchQuery) {
      setSearchCount(0);
      return;
    }
    const n = document.querySelectorAll('.chat-mark').length;
    setSearchCount(n);
  }, [searchOpen, searchQuery]);

  /** 欢迎页建议卡：把文案填进 composer（用户回车发送） */
  const fillComposer = (text: string) => {
    inputApi.current?.fill(text);
    inputApi.current?.focus();
  };
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<string>).detail;
      if (d) fillComposer(d);
    };
    window.addEventListener('cortex:welcome-suggest', h);
    return () => window.removeEventListener('cortex:welcome-suggest', h);
  }, []);

  return (
    <div className="flex-1 flex overflow-hidden min-w-0">
      <main className="flex-1 bg-surface flex flex-col overflow-hidden min-w-0 relative">
        {/* 按 threadId 重挂载 provider：每个会话一个全新 agent（消息表干净），
            挂载后对目标 threadId 发起 /connect 回放该线程历史 → 切换会话。
            provider 只包聊天列，切换会话不影响右侧工作区/终端。
            顶栏放在 provider 内：状态徽章经 useAgentContext 接真实 isRunning。 */}
        <CopilotKit key={threadId} runtimeUrl="/copilotkit" agent={agentId}>
          <div className="flex-1 min-h-0 flex flex-col">
            <ConversationTopBar
              title={sessionTitle}
              agentId={agentId}
              searchOpen={searchOpen}
              searchQuery={searchQuery}
              searchCount={searchCount}
              onToggleSearch={() => setSearchOpen((v) => !v)}
              onSearchQuery={setSearchQuery}
              panelOpen={railOpen}
              onTogglePanel={onToggleRail}
            />
            <div className="flex-1 min-h-0 flex flex-col">
            <CopilotChat
              agentId={agentId}
              threadId={threadId}
              labels={ZH_LABELS}
              messageView={messageView as any}
              input={inputSlot as any}
            />
            </div>
          </div>
        </CopilotKit>
      </main>
    </div>
  );
}

/* ── 系统设置（设计稿第 4 屏：账户与偏好） ─────────────────────────── */
const MODEL_STORAGE_KEY = 'cortex.default-model';

function SettingsView({
  theme,
  onToggleTheme,
}: {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}) {
  const [model, setModel] = useState<string>(() => {
    try {
      return localStorage.getItem(MODEL_STORAGE_KEY) || '快速';
    } catch {
      return '快速';
    }
  });
  const [telemetry, setTelemetry] = useState<boolean>(() => {
    try {
      return localStorage.getItem('cortex.telemetry') !== '0';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(MODEL_STORAGE_KEY, model);
      localStorage.setItem('cortex.telemetry', telemetry ? '1' : '0');
    } catch {
      /* 忽略 */
    }
  }, [model, telemetry]);

  const row = 'p-4 flex items-center justify-between hover:bg-surface-2 transition-colors';
  const iconBox = (tone: 'neutral' | 'primary') =>
    `h-9 w-9 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
      tone === 'primary' ? 'bg-primary-soft text-primary-soft-fg' : 'bg-surface-3 text-ink-soft'
    }`;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-8 py-8 flex justify-center bg-surface">
      <div className="w-full max-w-[760px] flex flex-col gap-6">
        <div className="flex flex-col gap-1">
          <h1 className="font-display text-[24px] font-bold text-ink tracking-tight">账户与偏好</h1>
          <p className="text-[12px] text-ink-soft">管理 Cortex 工作台的运行环境、视觉外观与遥测策略。</p>
        </div>

        {/* 设置组 */}
        <div className="bg-surface border border-line-soft rounded-2xl divide-y divide-line-soft overflow-hidden">
          {/* 界面外观 */}
          <button className={`${row} w-full text-left cursor-pointer`} onClick={onToggleTheme}>
            <div className="flex items-start gap-3.5">
              <div className={iconBox('neutral')}>
                <Palette className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-semibold text-ink">界面外观</span>
                  <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-surface-3 text-ink-soft">
                    {theme === 'light' ? '浅色主题（当前）' : '深色主题（当前）'}
                  </span>
                </div>
                <p className="text-[12px] text-ink-soft mt-0.5">在深色与浅色主题之间切换工作台外观</p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-ink-soft shrink-0">
              {theme === 'light' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              <ChevronDown className="w-4 h-4 -rotate-90" />
            </div>
          </button>

          {/* AI 默认模型（TODO(backend)：切换仅记忆偏好，实际模型路由未接） */}
          <div className={row} title="TODO(backend)：模型路由未接，当前仅记忆偏好">
            <div className="flex items-start gap-3.5">
              <div className={iconBox('primary')}>
                <Bot className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-semibold text-ink">AI 默认模型</span>
                  <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary-soft text-primary-soft-fg">
                    {model}
                  </span>
                </div>
                <p className="text-[12px] text-ink-soft mt-0.5">设置新会话默认调用的智能体模型版本与上下文窗口</p>
              </div>
            </div>
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="h-8 px-2 rounded-lg bg-surface-2 border border-line-soft text-[13px] text-ink outline-none shrink-0 cursor-pointer"
            >
              <option>快速</option>
              <option>均衡</option>
              <option>极致</option>
              <option>qwen3.8-27b</option>
            </select>
          </div>

          {/* 遥测与日志分享 */}
          <div className={row}>
            <div className="flex items-start gap-3.5">
              <div className={iconBox('neutral')}>
                <Activity className="w-5 h-5" />
              </div>
              <div>
                <span className="text-[14px] font-semibold text-ink">遥测与日志分享</span>
                <p className="text-[12px] text-ink-soft mt-0.5">向系统回传匿名诊断数据以帮助改进模型与容器调度</p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={telemetry}
              onClick={() => setTelemetry((v) => !v)}
              className={`relative h-6 w-11 rounded-full transition-colors shrink-0 ${
                telemetry ? 'bg-primary' : 'bg-surface-4'
              }`}
            >
              <span
                className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${
                  telemetry ? 'left-[22px]' : 'left-0.5'
                }`}
              />
            </button>
          </div>
        </div>

        {/* 沙箱安全信息卡 */}
        <div className="p-4 bg-surface-2 border border-line-soft rounded-xl flex items-center justify-between">
          <div className="flex items-center gap-3">
            <ShieldCheck className="w-5 h-5 text-ok shrink-0" />
            <div>
              <div className="text-[13px] font-semibold text-ink">沙箱安全状态</div>
              <div className="text-[12px] text-ink-soft">当前运行于非特权沙箱（wsuser），仅家目录可读写</div>
            </div>
          </div>
          <button
            className="px-3 py-1.5 rounded-lg border border-line-soft bg-surface text-[13px] font-medium text-ink-soft cursor-not-allowed opacity-60"
            disabled
            title="TODO(backend)"
          >
            更新凭据
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 可拖列分隔条：拖动调整其右侧那一列的宽度 ──────────────────── */
function ColumnResizer({
  current,
  onWidth,
  onReset,
  min = 140,
  max = 640,
}: {
  current: number;
  onWidth: (w: number) => void;
  onReset: () => void;
  min?: number;
  max?: number;
}) {
  const start = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = current;
    const move = (ev: PointerEvent) => {
      // 鼠标向左 → 列变宽
      const next = Math.max(min, Math.min(max, startW + (startX - ev.clientX)));
      onWidth(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    document.body.style.cursor = 'col-resize';
  };
  return (
    <div
      className="w-1 shrink-0 cursor-col-resize hover:bg-line active:bg-line transition-colors"
      onPointerDown={start}
      onDoubleClick={onReset}
      title="拖动调整宽度（双击复位）"
    />
  );
}

/* ── 主组件（已登录后的工作台） ──────────────────────────────────── */
function AuthedApp({ user, onLogout }: { user: { id: string; name: string }; onLogout: () => void }) {
  const agentId: AgentId = 'coordinatorAgent';
  /**
   * 会话 = CopilotKit 线程：threadId 即会话身份。后端 InMemoryAgentRunner 按
   * threadId 保存每次 run 的事件流；切换会话时 ChatArea 用该 threadId 重挂载
   * CopilotKit（全新 agent），对目标线程发起 /connect，运行时回放该线程的历史
   * 事件流，即完成"切换会话"（旧会话消息因 agent 全新而不会残留）。
   * 会话列表按用户持久化到 localStorage，刷新/重进后侧栏仍在。
   */
  const [items, setItems] = useState<HistItem[]>(() => loadStoredThreads(user.id));
  // 当前活动线程 id（恒有值）：要么是列表里的会话，要么是尚未登记进列表的"草稿"新会话。
  const [activeThreadId, setActiveThreadId] = useState<string>(() => newThreadId());
  const [sessionTitle, setSessionTitle] = useState('新会话');
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  // 中间列视图：对话 / 系统设置（设计稿第 4 屏）
  const [view, setView] = useState<'chat' | 'settings'>('chat');

  // 列表变化 → 落盘
  useEffect(() => {
    saveStoredThreads(user.id, items);
  }, [user.id, items]);
  // 全屏：状态提升到这里，全屏按钮放在第三列（工作区标签栏）
  const [fullscreen, setFullscreen] = useState(false);
  // 右侧工作区标签栏：wsOpen=是否显示；wsView=工作空间/终端；activeFile=当前打开的文件标签(null=无)
  const [wsOpen, setWsOpen] = useState(true);
  const [wsView, setWsView] = useState<'workspace' | 'terminal'>('workspace');
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [fileTabs, setFileTabs] = useState<string[]>([]);
  // 标签列可拖宽度
  const [viewWidth, setViewWidth] = useState(440);

  // 点「工作空间 / 终端」标签 → 切到该视图（文件标签关闭高亮，仍保留）
  const selectWsView = useCallback((v: 'workspace' | 'terminal') => {
    setWsOpen(true);
    setWsView(v);
    setActiveFile(null);
  }, []);

  // 点文件（或产物）→ 新开/激活一个文件标签
  const openFileTab = useCallback((path: string) => {
    setWsOpen(true);
    setFileTabs((tabs) => (tabs.includes(path) ? tabs : [...tabs, path]));
    setActiveFile(path);
  }, []);

  // present_files 卡片点击「文件」→ 打开对应工作区标签
  useEffect(() => {
    const h = (e: Event) => {
      const p = (e as CustomEvent<string>).detail;
      if (typeof p === 'string' && p) openFileTab(p);
    };
    window.addEventListener('cortex:open-file', h);
    return () => window.removeEventListener('cortex:open-file', h);
  }, [openFileTab]);

  // 关闭一个文件标签；若关闭的是当前激活的，回退到工作空间
  const closeFileTab = useCallback((path: string) => {
    setFileTabs((tabs) => tabs.filter((p) => p !== path));
    setActiveFile((cur) => {
      if (cur !== path) return cur;
      return null;
    });
    setWsView('workspace');
  }, []);

  // 主题：dark class 挂到 <html>（Tailwind v4 @custom-variant dark）
  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const next = t === 'light' ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', next === 'dark');
      return next;
    });
  }, []);

  // 首条消息 → 把"草稿线程"登记成正式会话（加入列表并置顶）
  const reportUser = useCallback(
    (text: string) => {
      const short = (n: number) => (text.length > n ? text.slice(0, n) + '…' : text);
      const tid = activeThreadId;
      setItems((cur) => {
        // 若当前线程已在列表里（同会话第二条消息起），只刷新时间
        if (cur.some((x) => x.threadId === tid)) {
          return cur.map((x) => (x.threadId === tid ? { ...x, time: nowStr(), date: todayStr() } : x));
        }
        return [{ threadId: tid, title: short(18), time: nowStr(), date: todayStr() }, ...cur].slice(0, 30);
      });
      setSessionTitle((t) => (t === '新会话' ? short(20) : t));
    },
    [activeThreadId],
  );

  // 切换会话：把 CopilotChat 的 threadId 指到目标线程 → 触发 /connect 回放该线程历史
  const selectSession = useCallback(
    (threadId: string) => {
      setActiveThreadId(threadId);
      const it = items.find((x) => x.threadId === threadId);
      setSessionTitle(it?.title ?? '新会话');
      setView('chat');
    },
    [items],
  );

  // 新对话：换一个全新（空）的 threadId，不清空列表；首条消息发出后由 reportUser 登记进列表
  const newChat = useCallback(() => {
    setActiveThreadId(newThreadId());
    setSessionTitle('新会话');
    setView('chat');
  }, []);

  // 删除单个会话；若删的是当前活动会话，回到全新草稿会话
  const deleteSession = useCallback(
    (threadId: string) => {
      setItems((cur) => cur.filter((x) => x.threadId !== threadId));
      if (threadId === activeThreadId) {
        setActiveThreadId(newThreadId());
        setSessionTitle('新会话');
      }
    },
    [activeThreadId],
  );

  // 清空全部会话
  const clearAllSessions = useCallback(() => {
    setItems([]);
    setActiveThreadId(newThreadId());
    setSessionTitle('新会话');
  }, []);

  return (
    // 切换会话只重挂载 ChatArea 内部的 CopilotKit（见 ChatArea），工作区/终端/侧栏不受影响。
    <div className="h-full flex flex-col overflow-hidden bg-surface text-ink">
      <div className="flex-1 flex overflow-hidden min-h-0">
        <SessionSidebar
          onNewChat={newChat}
          onOpenSettings={() => setView('settings')}
          items={items}
          activeThreadId={activeThreadId}
          onSelect={selectSession}
          onDelete={deleteSession}
          onClearAll={clearAllSessions}
          collapsed={collapsed}
          onToggleCollapsed={() => setCollapsed((v) => !v)}
          user={user}
          onLogout={onLogout}
        />
        {view === 'chat' ? (
          <ChatArea
            agentId={agentId}
            reportUser={reportUser}
            sessionTitle={sessionTitle}
            railOpen={wsOpen}
            threadId={activeThreadId}
            onToggleRail={() => setWsOpen((v) => !v)}
          />
        ) : (
          <div className="flex-1 flex flex-col min-w-0">
            <SettingsTopBar
              railOpen={wsOpen}
              onToggleRail={() => setWsOpen((v) => !v)}
            />
            <SettingsView theme={theme} onToggleTheme={toggleTheme} />
          </div>
        )}
        {/* 第三列：工作区（工作空间/终端）+ 文件标签，独立于聊天 provider，切换会话不重置 */}
        {wsOpen && (
          <>
            <ColumnResizer
              current={viewWidth}
              onWidth={setViewWidth}
              onReset={() => setViewWidth(440)}
              min={320}
              max={720}
            />
            <WorkspaceTabs
              width={viewWidth}
              activeView={wsView}
              activeFile={activeFile}
              fileTabs={fileTabs}
              onSelectView={selectWsView}
              onSelectFile={openFileTab}
              onCloseFile={closeFileTab}
              onClose={() => setWsOpen(false)}
              fullscreen={fullscreen}
              onToggleFullscreen={() => setFullscreen((v) => !v)}
            />
          </>
        )}
      </div>
    </div>
  );
}

/* 系统设置页顶栏（无对话搜索；状态徽章恒为「就绪」） */
function SettingsTopBar({
  railOpen,
  onToggleRail,
}: {
  railOpen: boolean;
  onToggleRail: () => void;
}) {
  return (
    <header className="h-12 border-b border-line-soft bg-surface px-5 flex items-center justify-between shrink-0 z-10">
      <div className="flex items-center gap-3 min-w-0">
        <span className="font-display text-[16px] font-semibold text-ink truncate">系统设置</span>
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-surface-3 text-ink-soft">
          <span className="w-1.5 h-1.5 rounded-full bg-ok" />
          就绪
        </span>
      </div>
      <button
        className="h-8 w-8 rounded-lg hover:bg-surface-3 flex items-center justify-center text-ink-soft hover:text-ink transition-colors"
        title={railOpen ? '收起工作区面板' : '打开工作区面板'}
        onClick={onToggleRail}
      >
        {railOpen ? <PanelRightClose className="w-[18px] h-[18px]" /> : <PanelRightOpen className="w-[18px] h-[18px]" />}
      </button>
    </header>
  );
}

/* ── 入口：登录闸门 ─────────────────────────────────────────────── */
export default function App() {
  const { user, loading, logout } = useAuth();

  if (loading) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-surface">
        <div className="flex items-center gap-2.5 text-ink-soft">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span className="text-[14px]">加载工作空间…</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="h-full w-full bg-surface">
        <AuthScreen />
      </div>
    );
  }

  return <AuthedApp user={user} onLogout={() => void logout()} />;
}
