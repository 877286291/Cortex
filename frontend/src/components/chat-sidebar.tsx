"use client";

import type {ChatNavItem, ChatNavItemId, ChatThread} from "../data/chat";

import {Comment, Person, Power} from "@gravity-ui/icons";
import {Avatar, Dropdown, Kbd, Label} from "@heroui/react";
import {Sidebar} from "@heroui-pro/react";
import Link from "next/link";
import {useCallback} from "react";
import type {CSSProperties} from "react";

import {CHAT_NAV_ITEMS, DEFAULT_AVATAR} from "../data/chat";
import {resolveChatActivePage} from "../data/chat";
import {useCortex} from "../lib/cortex-context";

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
        <Sidebar.Group>
          <Sidebar.GroupLabel>最近</Sidebar.GroupLabel>
          <Sidebar.Menu aria-label="最近会话">
            {threads.map((thread) => (
              <ChatSidebarThreadItem
                key={thread.id}
                basePath={basePath}
                disableNavigation={disableNavigation ?? false}
                idPrefix={idPrefix}
                pathname={pathname}
                thread={thread}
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
}

function ChatSidebarThreadItem({
  basePath,
  disableNavigation,
  idPrefix,
  pathname,
  thread,
}: ChatSidebarThreadItemProps) {
  const fullHref = `${basePath}/${thread.id}`;
  const isCurrent = pathname === fullHref || pathname === `/${thread.id}` || pathname === thread.id;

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
      <Sidebar.MenuLabel>{thread.title}</Sidebar.MenuLabel>
    </Sidebar.MenuItem>
  );
}
