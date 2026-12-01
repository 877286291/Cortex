"use client";

import type {ChatNavItem, ChatNavItemId, ChatThread} from "../data/chat";

import {
  Comment,
  EllipsisVertical,
  Pencil,
  Person,
  Pin,
  PinFill,
  PinSlash,
  Power,
  TrashBin,
} from "@gravity-ui/icons";
import {AlertDialog, Avatar, Button, Dropdown, Input, Kbd, Label, Modal} from "@heroui/react";
import {Sidebar} from "@heroui-pro/react";
import Link from "next/link";
import {useRouter} from "next/navigation";
import {useCallback, useMemo, useState} from "react";
import type {CSSProperties} from "react";

import {CHAT_NAV_ITEMS, DEFAULT_AVATAR} from "../data/chat";
import {resolveChatActivePage} from "../data/chat";
import {useCortex} from "../lib/cortex-context";
import {chatStrings} from "../i18n/strings";

export interface ChatSidebarProps {
  threads: readonly ChatThread[];
  pathname: string;
  basePath: string;
  disableNavigation?: boolean;
  onAction?: (id: ChatNavItemId) => void;
}

export function ChatSidebar({
  basePath,
  disableNavigation = false,
  onAction,
  pathname,
  threads,
}: ChatSidebarProps) {
  const contentProps = {
    basePath,
    disableNavigation,
    onAction,
    pathname,
    threads,
  };

  return (
    <>
      <Sidebar>
        <SidebarContents {...contentProps} />
        <Sidebar.Rail />
      </Sidebar>
      <Sidebar.Mobile>
        <SidebarContents {...contentProps} idPrefix="mobile-" />
      </Sidebar.Mobile>
    </>
  );
}

interface SidebarContentsProps extends ChatSidebarProps {
  idPrefix?: string;
}

function initialsOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  if (/^[\u4e00-\u9fa5]+$/.test(trimmed)) return trimmed.slice(0, 1);
  return trimmed
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

// 认证系统没有头像照片，用 soft 语义色做彩色底（对齐模板的彩色头像观感）；
// 按用户 ID 哈希取色，同一用户颜色稳定。
const AVATAR_TONES: CSSProperties[] = [
  {backgroundColor: "var(--accent-soft)", color: "var(--accent-soft-foreground)"},
  {backgroundColor: "var(--success-soft)", color: "var(--success-soft-foreground)"},
  {backgroundColor: "var(--warning-soft)", color: "var(--warning-soft-foreground)"},
  {backgroundColor: "var(--danger-soft)", color: "var(--danger-soft-foreground)"},
];

function avatarToneOf(key: string): CSSProperties {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

function SidebarUserHeader({disableNavigation = false}: {disableNavigation?: boolean}) {
  const {user, authReady, logout} = useCortex();

  const handleLogout = useCallback(async () => {
    await logout();
  }, [logout]);

  if (!authReady) {
    return (
      <div className="flex items-center gap-3 px-1 py-1">
        <Avatar className="size-9">
          <Avatar.Image alt="加载中" src={DEFAULT_AVATAR} />
          <Avatar.Fallback>-</Avatar.Fallback>
        </Avatar>
        <div className="flex min-w-0 flex-col" data-sidebar="label">
          <span className="text-muted text-sm font-medium leading-tight">…</span>
        </div>
      </div>
    );
  }

  if (!user) {
    // 未登录态按模板用户区样式（头像 + 主行 + 副行，无按钮）；
    // 整块可点击进入登录页，与已登录态的下拉触发器交互语言一致。
    const block = (
      <>
        <Avatar className="size-9">
          <Avatar.Image alt="未登录" src={DEFAULT_AVATAR} />
          <Avatar.Fallback style={AVATAR_TONES[0]}>
            <Person className="size-4" />
          </Avatar.Fallback>
        </Avatar>
        <div className="flex min-w-0 flex-col" data-sidebar="label">
          <span className="text-foreground text-sm font-medium leading-tight">未登录</span>
          <span className="text-muted text-xs font-medium leading-tight">登录以同步会话</span>
        </div>
      </>
    );

    if (disableNavigation) {
      return <div className="flex items-center gap-3 px-1 py-1">{block}</div>;
    }

    return (
      <Link
        aria-label="登录 / 注册"
        className="hover:bg-default flex w-full items-center gap-3 rounded-lg px-1 py-1 text-left outline-none"
        href="/login"
      >
        {block}
      </Link>
    );
  }

  // 静止态与 HeroUI Pro 聊天模板一致（头像 + 名称 + 账号，无额外按钮）；
  // 退出登录通过点击用户块唤起的下拉菜单完成。
  return (
    <Dropdown>
      <Dropdown.Trigger className="hover:bg-default flex w-full items-center gap-3 rounded-lg px-1 py-1 text-left outline-none">
        <Avatar className="size-9">
          <Avatar.Image alt={user.name} src={DEFAULT_AVATAR} />
          <Avatar.Fallback style={avatarToneOf(user.id)}>{initialsOf(user.name)}</Avatar.Fallback>
        </Avatar>
        <div className="flex min-w-0 flex-col" data-sidebar="label">
          <span className="text-foreground text-sm font-medium leading-tight">{user.name}</span>
          <span className="text-muted text-xs font-medium leading-tight">{user.id}</span>
        </div>
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom start">
        <Dropdown.Menu aria-label="账号操作">
          <Dropdown.Item id="logout" textValue="退出登录" variant="danger" onPress={handleLogout}>
            <Power className="text-danger size-4" />
            <Label>退出登录</Label>
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

function SidebarContents({
  basePath,
  disableNavigation,
  idPrefix = "",
  onAction,
  pathname,
  threads,
}: SidebarContentsProps) {
  const activePage = resolveChatActivePage(pathname, basePath);
  const router = useRouter();
  const {clearThreads, deleteThread, renameThread, setThreadPinned} = useCortex();
  const [pendingDelete, setPendingDelete] = useState<ChatThread | null>(null);
  const [pendingRename, setPendingRename] = useState<ChatThread | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [clearOpen, setClearOpen] = useState(false);

  const pinnedThreads = useMemo(() => threads.filter((t) => t.pinned), [threads]);
  const recentThreads = useMemo(() => threads.filter((t) => !t.pinned), [threads]);

  const isThreadPage = (threadId: string) => {
    const p = pathname || "";
    return p === `${basePath}/${threadId}` || p === `/${threadId}` || p === threadId;
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    deleteThread(pendingDelete.id);
    if (isThreadPage(pendingDelete.id)) router.push(`${basePath}/new`);
    setPendingDelete(null);
  };

  const confirmClear = () => {
    clearThreads();
    if (activePage.kind === "thread") router.push(`${basePath}/new`);
    setClearOpen(false);
  };

  const openRename = (thread: ChatThread) => {
    setRenameValue(thread.title);
    setPendingRename(thread);
  };

  const confirmRename = () => {
    if (!pendingRename) return;
    renameThread(pendingRename.id, renameValue);
    setPendingRename(null);
  };

  const togglePin = (thread: ChatThread) => {
    setThreadPinned(thread.id, !thread.pinned);
  };

  return (
    <>
      <Sidebar.Header>
        <SidebarUserHeader disableNavigation={disableNavigation} />
      </Sidebar.Header>
      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu aria-label="会话操作">
            {CHAT_NAV_ITEMS.map((item) => (
              <ChatSidebarActionItem
                key={item.id}
                activePageKind={activePage.kind}
                basePath={basePath}
                disableNavigation={disableNavigation ?? false}
                idPrefix={idPrefix}
                item={item}
                onAction={onAction}
              />
            ))}
          </Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Separator />
        {pinnedThreads.length > 0 ? (
          <Sidebar.Group>
            <Sidebar.GroupLabel>{chatStrings.threads.pinnedGroup}</Sidebar.GroupLabel>
            <Sidebar.Menu aria-label={chatStrings.threads.pinnedGroup}>
              {pinnedThreads.map((thread) => (
                <ChatSidebarThreadItem
                  key={thread.id}
                  basePath={basePath}
                  disableNavigation={disableNavigation ?? false}
                  idPrefix={idPrefix}
                  pathname={pathname}
                  thread={thread}
                  onDelete={setPendingDelete}
                  onPin={togglePin}
                  onRename={openRename}
                />
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        ) : null}
        <Sidebar.Group>
          <Sidebar.GroupLabel>
            <span className="flex flex-1 items-center justify-between">
              最近
              {!disableNavigation && threads.length > 0 ? (
                <button
                  aria-label="清空全部会话"
                  className="text-muted hover:text-danger text-xs font-medium transition-colors"
                  onClick={() => setClearOpen(true)}
                  type="button"
                >
                  {chatStrings.threads.clearAll}
                </button>
              ) : null}
            </span>
          </Sidebar.GroupLabel>
          <Sidebar.Menu aria-label="最近会话">
            {recentThreads.map((thread) => (
              <ChatSidebarThreadItem
                key={thread.id}
                basePath={basePath}
                disableNavigation={disableNavigation ?? false}
                idPrefix={idPrefix}
                pathname={pathname}
                thread={thread}
                onDelete={setPendingDelete}
                onPin={togglePin}
                onRename={openRename}
              />
            ))}
          </Sidebar.Menu>
          {!threads.length ? (
            <div className="text-muted px-3 py-2 text-xs">
              还没有会话，点「新建对话」开始吧。
            </div>
          ) : null}
        </Sidebar.Group>
      </Sidebar.Content>

      {pendingDelete ? (
        <AlertDialog.Backdrop isOpen onOpenChange={() => setPendingDelete(null)}>
          <AlertDialog.Container>
            <AlertDialog.Dialog className="sm:max-w-[400px]">
              <AlertDialog.Header>
                <AlertDialog.Icon status="danger">
                  <TrashBin className="size-5" />
                </AlertDialog.Icon>
                <AlertDialog.Heading>{chatStrings.threads.deleteTitle}</AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>{chatStrings.threads.deleteBody(pendingDelete.title)}</p>
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button slot="close" variant="tertiary">
                  {chatStrings.threads.cancel}
                </Button>
                <Button onPress={confirmDelete} slot="close" variant="danger">
                  {chatStrings.threads.delete}
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      ) : null}

      {clearOpen ? (
        <AlertDialog.Backdrop isOpen onOpenChange={() => setClearOpen(false)}>
          <AlertDialog.Container>
            <AlertDialog.Dialog className="sm:max-w-[400px]">
              <AlertDialog.Header>
                <AlertDialog.Icon status="danger">
                  <TrashBin className="size-5" />
                </AlertDialog.Icon>
                <AlertDialog.Heading>{chatStrings.threads.clearAllTitle}</AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>{chatStrings.threads.clearAllBody(threads.length)}</p>
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button slot="close" variant="tertiary">
                  {chatStrings.threads.cancel}
                </Button>
                <Button onPress={confirmClear} slot="close" variant="danger">
                  {chatStrings.threads.clearAllConfirm}
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      ) : null}

      {pendingRename ? (
        <Modal>
          <Modal.Backdrop isOpen onOpenChange={() => setPendingRename(null)}>
            <Modal.Container>
              <Modal.Dialog className="sm:max-w-[400px]">
                <Modal.Header>
                  <Modal.Heading>{chatStrings.threads.renameTitle}</Modal.Heading>
                </Modal.Header>
                <Modal.Body>
                  <Input
                    aria-label={chatStrings.threads.renameTitle}
                    autoFocus
                    className="w-full"
                    maxLength={60}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      // IME composition Enter confirms a candidate, not the form.
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) confirmRename();
                    }}
                    placeholder={chatStrings.threads.renamePlaceholder}
                    value={renameValue}
                  />
                </Modal.Body>
                <Modal.Footer>
                  <Button slot="close" variant="tertiary">
                    {chatStrings.threads.cancel}
                  </Button>
                  <Button onPress={confirmRename} slot="close">
                    {chatStrings.threads.renameSave}
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      ) : null}
    </>
  );
}

interface ChatSidebarActionItemProps {
  activePageKind: ReturnType<typeof resolveChatActivePage>["kind"];
  basePath: string;
  disableNavigation: boolean;
  idPrefix: string;
  item: ChatNavItem;
  onAction?: (id: ChatNavItemId) => void;
}

function ChatSidebarActionItem({
  activePageKind,
  basePath,
  disableNavigation,
  idPrefix,
  item,
  onAction,
}: ChatSidebarActionItemProps) {
  const Icon = item.icon;
  const fullHref = item.href ? basePath + item.href : undefined;
  const isCurrent = activePageKind !== "thread" && item.id === activePageKind;

  const handlePress = () => {
    if (disableNavigation) return;
    onAction?.(item.id);
  };

  return (
    <Sidebar.MenuItem
      href={item.href && !disableNavigation ? fullHref : undefined}
      id={`${idPrefix}${item.id}`}
      isCurrent={Boolean(isCurrent)}
      textValue={item.label}
      onPress={handlePress}
    >
      <Sidebar.MenuIcon>
        <Icon className="size-4" />
      </Sidebar.MenuIcon>
      <Sidebar.MenuLabel>{item.label}</Sidebar.MenuLabel>
      {item.shortcut ? (
        <Sidebar.MenuChip>
          <Kbd className="text-[11px]">{item.shortcut}</Kbd>
        </Sidebar.MenuChip>
      ) : null}
    </Sidebar.MenuItem>
  );
}

interface ChatSidebarThreadItemProps {
  basePath: string;
  disableNavigation: boolean;
  idPrefix: string;
  pathname: string;
  thread: ChatThread;
  onDelete?: (thread: ChatThread) => void;
  onPin?: (thread: ChatThread) => void;
  onRename?: (thread: ChatThread) => void;
}

function ChatSidebarThreadItem({
  basePath,
  disableNavigation,
  idPrefix,
  onDelete,
  onPin,
  onRename,
  pathname,
  thread,
}: ChatSidebarThreadItemProps) {
  const fullHref = `${basePath}/${thread.id}`;
  const isCurrent = pathname === fullHref || pathname === `/${thread.id}` || pathname === thread.id;
  const pinLabel = thread.pinned ? chatStrings.threads.unpin : chatStrings.threads.pin;

  return (
    <Sidebar.MenuItem
      href={disableNavigation ? undefined : fullHref}
      id={`${idPrefix}${thread.id}`}
      isCurrent={isCurrent}
      textValue={thread.title}
    >
      <Sidebar.MenuIcon>
        <Comment className="size-4" />
      </Sidebar.MenuIcon>
      <Sidebar.MenuLabel>
        {thread.pinned ? (
          <span className="flex min-w-0 items-center gap-1">
            <PinFill className="text-muted size-3 shrink-0" />
            <span className="truncate">{thread.title}</span>
          </span>
        ) : (
          thread.title
        )}
      </Sidebar.MenuLabel>
      {!disableNavigation && onDelete && onPin && onRename ? (
        <Sidebar.MenuActions className="ml-auto">
          {/* Official HeroUI sidebar pattern: a Dropdown trigger styled as a
              menu action (hidden until the row is hovered). */}
          <Dropdown>
            <Dropdown.Trigger
              aria-label={`${chatStrings.threads.moreActions}：${thread.title}`}
              className="sidebar__menu-action"
              data-slot="sidebar-menu-action"
            >
              <EllipsisVertical className="text-muted size-3.5" />
            </Dropdown.Trigger>
            <Dropdown.Popover className="w-44" offset={6} placement="right top">
              <Dropdown.Menu aria-label={chatStrings.threads.moreActions}>
                <Dropdown.Item
                  id="rename"
                  onPress={() => onRename(thread)}
                  textValue={chatStrings.threads.rename}
                >
                  <Pencil className="text-muted size-4 shrink-0" />
                  <Label>{chatStrings.threads.rename}</Label>
                </Dropdown.Item>
                <Dropdown.Item id="pin" onPress={() => onPin(thread)} textValue={pinLabel}>
                  {thread.pinned ? (
                    <PinSlash className="text-muted size-4 shrink-0" />
                  ) : (
                    <Pin className="text-muted size-4 shrink-0" />
                  )}
                  <Label>{pinLabel}</Label>
                </Dropdown.Item>
                <Dropdown.Item
                  id="delete"
                  onPress={() => onDelete(thread)}
                  textValue={chatStrings.threads.delete}
                  variant="danger"
                >
                  <TrashBin className="text-danger size-4 shrink-0" />
                  <Label>{chatStrings.threads.delete}</Label>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        </Sidebar.MenuActions>
      ) : null}
    </Sidebar.MenuItem>
  );
}
