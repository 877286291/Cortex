"use client";

import type {ChatActivePage} from "../data/chat";

import {ArrowRightToSquare, Magnifier} from "@gravity-ui/icons";
import {Button, Kbd, Tooltip} from "@heroui/react";
import {AppLayout, Navbar, Sidebar} from "@heroui-pro/react";
import {useMemo} from "react";

import {useCortex} from "../lib/cortex-context";

const NAV_TITLES: Record<Exclude<ChatActivePage["kind"], "thread">, {title: string; subtitle: string}> = {
  explore: {subtitle: "探索 Cortex 能做什么的入门提示", title: "探索"},
  library: {subtitle: "已保存的提示词、语气预设和可复用会话", title: "资料库"},
  new: {subtitle: "开启一段全新对话", title: "新建对话"},
};

export interface ChatNavbarProps {
  activePage: ChatActivePage;
  onSearch?: () => void;
}

export function ChatNavbar({activePage, onSearch}: ChatNavbarProps) {
  const {threads} = useCortex();

  const isThread = activePage.kind === "thread";
  const thread = useMemo(
    () => (isThread ? threads.find((t) => t.id === activePage.threadId) : undefined),
    [isThread, threads, activePage],
  );

  let title: string;
  let subtitle: string;

  if (isThread) {
    title = thread?.title ?? "对话";
    subtitle = thread?.updatedAt ? `更新于 ${thread.updatedAt}` : "实时对话";
  } else {
    title = NAV_TITLES[activePage.kind].title;
    subtitle = NAV_TITLES[activePage.kind].subtitle;
  }

  return (
    <Navbar maxWidth="full">
      <Navbar.Header>
        <AppLayout.MenuToggle />
        <Sidebar.Trigger />
        <div className="flex min-w-0 flex-col">
          <h1 className="text-foreground truncate text-sm font-semibold sm:text-base">{title}</h1>
          {subtitle ? <span className="text-muted truncate text-xs">{subtitle}</span> : null}
        </div>
        <Navbar.Spacer />
        <div className="flex items-center gap-2">
          <Tooltip delay={0}>
            <Button aria-label="搜索会话" size="sm" variant="tertiary" onPress={onSearch}>
              <Magnifier className="size-4" />
              <span className="hidden sm:inline">搜索</span>
            </Button>
            <Tooltip.Content placement="bottom">
              <div className="flex items-center gap-2 text-xs">
                <span>搜索会话</span>
                <Kbd className="text-[10px]">⌘K</Kbd>
              </div>
            </Tooltip.Content>
          </Tooltip>
          {isThread ? (
            <Tooltip delay={0}>
              <Button className="hidden md:inline-flex" isDisabled size="sm">
                <ArrowRightToSquare className="size-4" />
                分享
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">后端暂未提供分享链接</span>
              </Tooltip.Content>
            </Tooltip>
          ) : null}
        </div>
      </Navbar.Header>
    </Navbar>
  );
}
