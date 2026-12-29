"use client";

import type {ChatActivePage} from "../data/chat";

import {LayoutSideContentRight, Magnifier} from "@gravity-ui/icons";
import {Button, Kbd, Tooltip} from "@heroui/react";
import {AppLayout, AppLayoutAsideTrigger, Navbar, Sidebar, useSidebar} from "@heroui-pro/react";
import Link from "next/link";
import {useEffect, useMemo, useState} from "react";

import {projectsApi, threadProject} from "../lib/projects";
import {CortexMark} from "./cortex-mark";
import {TaskNotices} from "./task-notices";
import {ThemeSwitch} from "./theme-switch";
import {useCortex} from "../lib/cortex-context";

export interface ChatNavbarProps {
  activePage: ChatActivePage;
  onSearch?: () => void;
}

function ProjectLink({id}: {id: string}) {
  const [name, setName] = useState("项目空间");

  useEffect(() => {
    let active = true;
    projectsApi.get(id).then((item) => {
      if (active) setName(item.name);
    }).catch(() => {});
    return () => { active = false; };
  }, [id]);

  return <Link className="text-accent max-w-[30vw] truncate text-sm" href={"/projects/" + id} title={name}>← {name}</Link>;
}

export function ChatNavbar({activePage, onSearch}: ChatNavbarProps) {
  const {threads} = useCortex();
  const {isOpen, isMobile} = useSidebar();

  const project = activePage.kind === "thread" ? threadProject(activePage.threadId) : undefined;
  const isThread = activePage.kind === "thread";
  const thread = useMemo(
    () => (isThread ? threads.find((t) => t.id === activePage.threadId) : undefined),
    [isThread, threads, activePage],
  );

  const threadSubtitle = thread?.updatedAt ? `更新于 ${thread.updatedAt}` : "实时对话";

  return (
    <Navbar maxWidth="full">
      <Navbar.Header className={isThread ? "border-separator border-b" : undefined}>
        <AppLayout.MenuToggle aria-label="打开导航" />
        {!isOpen && <Sidebar.Trigger aria-label="展开侧边栏" />}
        {project && <ProjectLink key={project} id={project} />}
        {isThread ? (
          <div className="flex min-w-0 items-center gap-2.5" title={threadSubtitle}>
            <h1 className="text-foreground truncate text-sm font-semibold sm:text-base">{thread?.title ?? "对话"}</h1>
            <span className="text-muted sr-only shrink-0 text-xs lg:not-sr-only">{threadSubtitle}</span>
          </div>
        ) : (!isOpen || isMobile) && (
          <div className="flex min-w-0 items-center gap-2">
            <CortexMark className="size-6 shrink-0 text-[var(--cortex-ink)]" />
            <span className="truncate font-semibold tracking-tight max-[350px]:sr-only">Cortex</span>
          </div>
        )}
        <Navbar.Spacer />
        <div className="text-muted flex shrink-0 items-center gap-1 sm:gap-2">
          <TaskNotices />
          <Tooltip delay={0}>
            <Button aria-label="搜索会话" isIconOnly size="sm" variant="ghost" onPress={onSearch}>
              <Magnifier className="size-4" />
            </Button>
            <Tooltip.Content placement="bottom">
              <div className="flex items-center gap-2 text-xs">
                <span>搜索会话</span>
                <Kbd className="text-[10px]">⌘K</Kbd>
              </div>
            </Tooltip.Content>
          </Tooltip>
          <ThemeSwitch />
          <AppLayoutAsideTrigger
            aria-label="切换工作区"
            className="cortex-workspace-toggle"
            isIconOnly={false}
            closedTooltip="显示工作区（⌘⇧B）"
            openTooltip="隐藏工作区（⌘⇧B）"
          >
            <LayoutSideContentRight aria-hidden className="size-4" />
            <span className="hidden md:inline">工作区</span>
          </AppLayoutAsideTrigger>
        </div>
      </Navbar.Header>
    </Navbar>
  );
}
