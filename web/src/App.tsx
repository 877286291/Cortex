import { useCallback, useState, useEffect, type ReactNode } from 'react';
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
} from 'lucide-react';
import { CopilotKit, CopilotChat } from '@copilotkit/react-core/v2';
import type { CopilotChatLabels } from '@copilotkit/react-core/v2';
import { ChatMessageView, type ChatMessage } from '@/chat-message-view';
import { ChatInputArea } from '@/chat-input-area';
import { useDismiss } from '@/use-dismiss';
import { useAuth } from '@/use-auth';
import { AuthScreen } from '@/auth-screen';
import { WorkspaceTabs } from '@/workspace-panel';
import './App.css';

/**
 * Cortex 智能体工作台 · WorkBuddy 风格（1:1 结构 + 纯中性黑白，实测对齐）。
 *
 * 关键结构（对照 www.workbuddy.cn/app 实测）：
 *  - 没有全局顶栏 / 底部状态条；主区从顶部铺满。
 *  - 侧栏 280px：品牌+图标 / 导航 tab（新建任务·专家·资料库·更多）/ 最近 / Aurora 用户卡。
 *  - 欢迎屏：标题(居中) → 功能入口 chips(左对齐换行) → composer(960) → 建议(纵向左对齐)。
 *  - 会话页：轻量顶栏（标题在左 + 右侧图标），消息区走 CopilotKit v2 默认 ScrollView 自动钉底。
 *  - 配色：边 #e6e6e6，填充 #f2f2f2/#f7f7f7/#ebebeb，文字 black/90·70·50·40，唯一彩色 = 红点 #f64041。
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
interface HistItem {
  title: string;
  agent: string;
  turns: number;
  time: string;
}

const NAV: { label: string; icon?: ReactNode; action?: boolean; hint?: string }[] = [
  { label: '新建对话', icon: <Plus className="w-4 h-4" />, action: true },
  { label: '专家·技能·连接器', hint: 'TODO(backend)' },
  { label: '资料库', hint: 'TODO(backend)' },
  { label: '更多', hint: 'TODO(backend)' },
];

/* 消息中心占位通知（TODO(backend)：接真实通知） */
const NOTIFS = [
  { id: 'n1', title: '积分到账 +500', time: '2 小时前', read: false },
  { id: 'n2', title: '模型更新：qwen3.8-27b 上线', time: '昨天', read: false },
  { id: 'n3', title: '欢迎使用 Cortex 多智能体平台', time: '3 天前', read: true },
];

function SessionSidebar({
  onNewChat,
  items,
  activeIndex = 0,
  onSelect,
  collapsed,
  onToggleCollapsed,
  theme,
  onToggleTheme,
  user,
  onLogout,
}: {
  onNewChat: () => void;
  items: HistItem[];
  activeIndex?: number;
  onSelect?: (i: number) => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  user: { id: string; name: string } | null;
  onLogout: () => void;
}) {
  const [notifOpen, setNotifOpen] = useState(false);
  const [acctOpen, setAcctOpen] = useState(false);
  const notifBox = useDismiss(notifOpen, () => setNotifOpen(false));
  const acctBox = useDismiss(acctOpen, () => setAcctOpen(false));

  const iconBtn =
    'h-8 w-8 rounded-lg hover:bg-[#f2f2f2] flex items-center justify-center text-black/60 transition-colors';

  return (
    <aside
      className={`bg-white border-r border-[#e6e6e6] flex flex-col shrink-0 transition-[width] duration-200 ${
        collapsed ? 'w-14' : 'w-[280px]'
      }`}
    >
      {/* 顶行：品牌 + 图标 */}
      <div className={`h-[52px] flex items-center gap-2 shrink-0 ${collapsed ? 'px-2 justify-center' : 'px-3'}`}>
        {collapsed ? (
          <div className="h-6 w-6 rounded-md bg-black flex items-center justify-center shrink-0" title="Cortex">
            <Zap className="w-3.5 h-3.5 text-white" fill="white" />
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <div className="h-6 w-6 rounded-md bg-black flex items-center justify-center shrink-0">
                <Zap className="w-3.5 h-3.5 text-white" fill="white" />
              </div>
              <span className="text-sm font-semibold text-black tracking-tight truncate">Cortex</span>
            </div>
            <div className="ml-auto flex items-center gap-0.5">
              <button className={iconBtn} title="搜索（TODO(backend)）">
                <Search className="w-[18px] h-[18px]" />
              </button>
              <button className={iconBtn} onClick={onToggleCollapsed} title="收起侧边栏">
                <PanelLeftClose className="w-[18px] h-[18px]" />
              </button>
            </div>
          </>
        )}
      </div>

      {/* 收起态：仅导航图标 */}
      {collapsed ? (
        <div className="px-2 py-2 space-y-1">
          <button className={`${iconBtn} mx-auto`} onClick={onNewChat} title="新建对话">
            <Plus className="w-[18px] h-[18px]" />
          </button>
          <div className="h-px bg-[#f2f2f2] my-1" />
          <button className={`${iconBtn} mx-auto`} onClick={onToggleCollapsed} title="展开侧边栏">
            <PanelLeft className="w-[18px] h-[18px]" />
          </button>
        </div>
      ) : (
        <>
          {/* 导航 tab */}
          <div className="px-3 pb-2 space-y-0.5 shrink-0">
            {NAV.map((n, i) => (
              <button
                key={n.label}
                onClick={n.action ? onNewChat : undefined}
                className={`w-full h-8 rounded-lg flex items-center gap-2 px-3 text-sm transition-colors ${
                  i === 0 ? 'bg-[#f2f2f2] text-black font-medium' : 'text-black/70 hover:bg-[#f7f7f7]'
                }`}
                title={n.hint}
              >
                {n.icon}
                <span className="truncate">{n.label}</span>
                {n.hint && <span className="ml-auto text-[10px] text-black/30 font-mono">TODO</span>}
              </button>
            ))}
          </div>

          {/* 最近会话（可点切换） */}
          <div className="flex-1 overflow-y-auto px-3 py-2">
            <div className="px-2 py-1 text-xs font-medium text-black/40">最近</div>
            <div className="space-y-0.5 mt-0.5">
              {items.map((it, i) => (
                <button
                  key={`${it.title}-${i}`}
                  onClick={() => onSelect?.(i)}
                  className={`group relative w-full flex items-center gap-1.5 px-3 py-2 rounded-lg transition-all text-left ${
                    i === activeIndex ? 'bg-[#f2f2f2]' : 'hover:bg-[#f7f7f7]'
                  }`}
                >
                  {i === activeIndex && <span className="w-1.5 h-1.5 rounded-full bg-[#f64041] shrink-0" />}
                  <p className={`truncate text-sm leading-tight ${i === activeIndex ? 'text-black font-medium' : 'text-black/70'}`}>
                    {it.title}
                  </p>
                  <span className="ml-auto font-mono text-[11px] text-black/30 shrink-0">{it.time}</span>
                </button>
              ))}
              {items.length === 0 && (
                <div className="px-2 py-2 text-sm text-black/40">暂无会话，开始新的对话吧</div>
              )}
            </div>
          </div>

          {/* 底部：用户卡 + 消息中心 */}
          <div className="p-3 border-t border-[#f2f2f2] flex items-center gap-2 shrink-0">
            <div className="relative flex items-center gap-2.5 min-w-0 flex-1" ref={acctBox}>
              <button
                onClick={() => setAcctOpen((v) => !v)}
                className="flex items-center gap-2.5 min-w-0 flex-1 text-left hover:opacity-90 transition-opacity"
                title="账户设置"
              >
                <div className="w-8 h-8 rounded-full bg-black text-white flex items-center justify-center text-xs font-medium shrink-0">
                  {user?.name?.slice(0, 1) || '?'}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-black/90 truncate">{user?.id ?? '未登录'}</p>
                  <p className="text-xs text-black/40 truncate">{user?.name ?? 'Aurora'}</p>
                </div>
              </button>
              {acctOpen && (
                <div className="absolute bottom-12 left-0 w-60 rounded-xl border border-[#e6e6e6] bg-white shadow-[0_8px_24px_-8px_rgba(0,0,0,0.12)] p-1.5 z-30">
                  <div className="px-2.5 py-2">
                    <p className="text-[10px] text-black/30 font-mono">已登录</p>
                    <p className="text-sm font-medium text-black/90 truncate">{user?.name}</p>
                    <p className="text-xs text-black/40 truncate">{user?.id}</p>
                  </div>
                  <div className="h-px bg-[#f2f2f2] my-1" />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(user?.id ?? '').catch(() => {});
                      setAcctOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
                  >
                    <Copy className="w-4 h-4 text-black/50" /> 复制用户 ID
                  </button>
                  <button
                    type="button"
                    onClick={onToggleTheme}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
                  >
                    {theme === 'light' ? <Moon className="w-4 h-4 text-black/50" /> : <Sun className="w-4 h-4 text-black/50" />}
                    {theme === 'light' ? '深色模式' : '浅色模式'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAcctOpen(false);
                      onLogout();
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
                  >
                    <LogOut className="w-4 h-4 text-black/50" /> 退出登录
                  </button>
                </div>
              )}
            </div>
            <div className="relative" ref={notifBox}>
              <button className={iconBtn} onClick={() => setNotifOpen((v) => !v)} title="消息中心">
                <Bell className="w-[18px] h-[18px]" />
              </button>
              {notifOpen && (
                <div className="absolute bottom-10 right-0 w-80 rounded-xl border border-[#e6e6e6] bg-white shadow-[0_8px_24px_-8px_rgba(0,0,0,0.12)] z-30">
                  <div className="px-3.5 py-2.5 border-b border-[#f2f2f2] flex items-center justify-between">
                    <span className="text-sm font-semibold text-black">消息中心</span>
                    <span className="text-[10px] text-black/30 font-mono">TODO(backend)</span>
                  </div>
                  <div className="max-h-72 overflow-y-auto p-1.5">
                    {NOTIFS.map((n) => (
                      <div
                        key={n.id}
                        className={`flex items-start gap-2.5 px-2.5 py-2 rounded-lg ${n.read ? '' : 'bg-[#f7f7f7]'}`}
                      >
                        <span className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${n.read ? 'bg-black/20' : 'bg-[#f64041]'}`} />
                        <div className="min-w-0">
                          <p className="text-sm text-black/90 leading-snug">{n.title}</p>
                          <p className="text-xs text-black/40 mt-0.5">{n.time}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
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

/* ── 会话页轻量顶栏（对照 WorkBuddy workbuddy-topbar-options） ── */
function ConversationTopBar({
  title,
  searchOpen,
  searchQuery,
  searchCount,
  onToggleSearch,
  onSearchQuery,
  panelOpen,
  onTogglePanel,
}: {
  title: string;
  searchOpen: boolean;
  searchQuery: string;
  searchCount: number;
  onToggleSearch: () => void;
  onSearchQuery: (q: string) => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
}) {
  const btn =
    'h-8 w-8 rounded-lg hover:bg-[#f2f2f2] flex items-center justify-center text-black/60 hover:text-black/90 transition-colors';
  const icon = 'w-[18px] h-[18px]';
  return (
    <header className="h-[56px] px-6 flex items-center gap-3 shrink-0 relative">
      <span className="text-base font-semibold text-black truncate min-w-0">{title}</span>
      <div className="ml-auto flex items-center gap-1">
        <button className={btn} title="对话内搜索" onClick={onToggleSearch}>
          <Search className={icon} />
        </button>
        <button className={btn} title={panelOpen ? '收起工作区面板' : '打开工作区面板'} onClick={onTogglePanel}>
          {panelOpen ? <PanelRightClose className={icon} /> : <PanelRightOpen className={icon} />}
        </button>
      </div>

      {/* 对话内搜索浮层 */}
      {searchOpen && (
        <div className="absolute right-6 top-11 z-50 w-72 rounded-xl border border-[#e6e6e6] bg-white shadow-[0_12px_32px_rgba(0,0,0,0.14)] p-2.5 flex flex-col gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-black/40" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => onSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && onToggleSearch()}
              placeholder="在对话中搜索"
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#f7f7f7] border-0 text-[13px] text-black outline-none placeholder:text-black/40"
            />
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[12px] text-black/45 min-w-[54px]">
              {searchQuery ? `${searchCount} 处匹配` : '输入关键词'}
            </span>
            <div className="ml-auto flex items-center gap-0.5">
              <button
                className="h-7 w-7 rounded-md hover:bg-[#f2f2f2] flex items-center justify-center text-black/60"
                title="上一个"
                onClick={() => document.querySelectorAll('.chat-mark')[Math.max(0, searchCount - 1)]?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                <ChevronUp className="w-4 h-4" />
              </button>
              <button
                className="h-7 w-7 rounded-md hover:bg-[#f2f2f2] flex items-center justify-center text-black/60"
                title="下一个"
                onClick={() => document.querySelector('.chat-mark')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                <ChevronDown className="w-4 h-4" />
              </button>
              <button className="h-7 w-7 rounded-md hover:bg-[#f2f2f2] flex items-center justify-center text-black/60" title="关闭" onClick={onToggleSearch}>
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
  showTopBar,
  rightSlot,
  onToggleRail,
  railOpen,
}: {
  agentId: AgentId;
  reportUser: (text: string) => void;
  sessionTitle: string;
  showTopBar: boolean;
  rightSlot?: ReactNode;
  onToggleRail: () => void;
  railOpen: boolean;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const inputSlot = useCallback(
    (props: Record<string, unknown>) => (
      <ChatInputArea
        {...(props as object)}
        reporter={{ reportUser }}
        frameClassName={showTopBar ? 'max-w-[867px] mx-auto' : 'w-full'}
      />
    ),
    [reportUser, showTopBar],
  );

  // 对话内搜索：messageView 透传 searchQuery；统计高亮数
  const [searchCount, setSearchCount] = useState(0);
  const messageView = useCallback(
    (props: unknown) => (
      <ChatMessageView {...(props as { messages: ChatMessage[]; searchQuery?: string; isRunning?: boolean })} searchQuery={searchOpen ? searchQuery : ''} />
    ),
    [searchOpen, searchQuery],
  );
  useEffect(() => {
    if (!searchOpen || !searchQuery) {
      setSearchCount(0);
      return;
    }
    const n = document.querySelectorAll('.chat-mark').length;
    setSearchCount(n);
  }, [searchOpen, searchQuery]);

  return (
    <div className="flex-1 flex overflow-hidden min-w-0">
      <main className="flex-1 bg-white flex flex-col overflow-hidden min-w-0">
        {showTopBar && (
          <ConversationTopBar
            title={sessionTitle}
            searchOpen={searchOpen}
            searchQuery={searchQuery}
            searchCount={searchCount}
            onToggleSearch={() => setSearchOpen((v) => !v)}
            onSearchQuery={setSearchQuery}
            panelOpen={railOpen}
            onTogglePanel={onToggleRail}
          />
        )}
        <div className="flex-1 flex flex-col min-h-0">
        <CopilotChat
          agentId={agentId}
          labels={ZH_LABELS}
          messageView={messageView as any}
          input={inputSlot as any}
          welcomeScreen={((props: { input?: ReactNode }) => (
            <div className="flex-1 min-h-0 overflow-y-auto">
              <div className="min-h-full w-full flex flex-col items-center justify-center px-8 py-10">
                <div className="w-full max-w-[960px] flex flex-col">
                  {/* 标题（居中） */}
                  <h1 className="self-center text-[30px] font-semibold text-black leading-[42px] tracking-tight">
                    Cortex，我帮你
                  </h1>

                  {/* composer */}
                  <div className="mt-6 w-full">{props.input}</div>
                </div>
              </div>
            </div>
          )) as any}
        />
      </div>
      </main>

      {/* 右侧工作区：窄操作栏 + 按需弹出的工作空间/终端（第三列，可隐藏） */}
      {rightSlot}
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
      className="w-1 shrink-0 cursor-col-resize hover:bg-[#dcdcdc] active:bg-[#d0d0d0] transition-colors"
      onPointerDown={start}
      onDoubleClick={onReset}
      title="拖动调整宽度（双击复位）"
    />
  );
}

/* ── 主组件（已登录后的工作台） ──────────────────────────────────── */
function AuthedApp({ user, onLogout }: { user: { id: string; name: string }; onLogout: () => void }) {
  const agentId: AgentId = 'coordinatorAgent';
  const [sessionKey, setSessionKey] = useState(0);
  const [history, setHistory] = useState<Record<string, HistItem[]>>({});
  const [sessionTitle, setSessionTitle] = useState('新会话');
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [activeSession, setActiveSession] = useState(0);
  // 全屏：状态提升到这里，全屏按钮放在第三列（工作区标签栏）
  const [fullscreen, setFullscreen] = useState(false);
  // 右侧工作区标签栏：wsOpen=是否显示；wsView=工作空间/终端；activeFile=当前打开的文件标签(null=无)
  const [wsOpen, setWsOpen] = useState(true);
  const [wsView, setWsView] = useState<'workspace' | 'terminal'>('workspace');
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [fileTabs, setFileTabs] = useState<string[]>([]);
  // 标签列可拖宽度
  const [viewWidth, setViewWidth] = useState(440);
  const active = AGENTS.find((a) => a.id === agentId)!;
  const items = history[agentId] ?? [];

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

  // 关闭一个文件标签；若关闭的是当前激活的，回退到工作空间
  const closeFileTab = useCallback((path: string) => {
    setFileTabs((tabs) => tabs.filter((p) => p !== path));
    setActiveFile((cur) => {
      if (cur !== path) return cur;
      return null;
    });
    setWsView('workspace');
  }, []);

  // 主题：dark class 挂到 <html>（Tailwind v4 需配 @custom-variant，当前仅切 class 占位）
  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const next = t === 'light' ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', next === 'dark');
      return next;
    });
  }, []);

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
      setActiveSession(0);
      setSessionTitle((t) =>
        t === '新会话' ? (text.length > 20 ? text.slice(0, 20) + '…' : text) : t,
      );
    },
    [agentId, active.label],
  );

  // 切换历史会话：TODO(backend) 重新加载对应会话的完整消息（当前仅高亮 + 标题，
  // 因为 CopilotKit 会话消息未在本地持久化，无法真实回放到旧会话）
  const selectSession = useCallback(
    (i: number) => {
      setActiveSession(i);
      const it = items[i];
      if (it) setSessionTitle(it.title);
    },
    [items],
  );

  return (
    <CopilotKit key={`${user.id}:${sessionKey}`} runtimeUrl="/copilotkit" agent={agentId}>
      <div className="h-full flex flex-col overflow-hidden text-black bg-white select-none">
        {/* 主体两栏（无全局顶栏 / 底部状态条，对照 WorkBuddy） */}
        <div className="flex-1 flex overflow-hidden min-h-0">
          <SessionSidebar
            onNewChat={() => {
              setHistory((h) => ({ ...h, [agentId]: [] }));
              setSessionTitle('新会话');
              setActiveSession(0);
              setSessionKey((k) => k + 1);
            }}
            items={items}
            activeIndex={activeSession}
            onSelect={selectSession}
            collapsed={collapsed}
            onToggleCollapsed={() => setCollapsed((v) => !v)}
            theme={theme}
            onToggleTheme={toggleTheme}
            user={user}
            onLogout={onLogout}
          />
          <ChatArea
            agentId={agentId}
            reportUser={reportUser}
            sessionTitle={sessionTitle}
            showTopBar
            railOpen={wsOpen}
            onToggleRail={() => setWsOpen((v) => !v)}
            rightSlot={
              wsOpen ? (
                <>
                  {/* 标签列左缘：拖动调宽 */}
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
              ) : null
            }
          />
        </div>
      </div>
    </CopilotKit>
  );
}

/* ── 入口：登录闸门 ─────────────────────────────────────────────── */
export default function App() {
  const { user, loading, logout } = useAuth();

  if (loading) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-white">
        <div className="flex items-center gap-2.5 text-black/50">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span className="text-[14px]">加载工作空间…</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="h-full w-full bg-white">
        <AuthScreen />
      </div>
    );
  }

  return <AuthedApp user={user} onLogout={() => void logout()} />;
}
