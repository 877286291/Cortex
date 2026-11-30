"use client";

import type {ChatNavItemId, ChatThread} from "../data/chat";
import type {ReactNode} from "react";

import {AppLayout} from "@heroui-pro/react";
import {usePathname, useRouter} from "next/navigation";
import {Suspense, useCallback, useEffect, useMemo, useState} from "react";

import {CHAT_NAV_ITEMS, resolveChatActivePage} from "../data/chat";
import {useCortex} from "../lib/cortex-context";

import {ChatNavbar} from "./chat-navbar";
import {ChatSearchDialog} from "./chat-search-dialog";
import {ChatSidebar} from "./chat-sidebar";

interface ChatNavbarWithPathnameProps {
  basePath: string;
  onSearch?: () => void;
}

interface ChatSidebarWithPathnameProps {
  basePath: string;
  disableNavigation: boolean;
  onAction: (id: ChatNavItemId) => void;
}

function ChatNavbarWithPathname({basePath, onSearch}: ChatNavbarWithPathnameProps) {
  const pathname = usePathname();

  return <ChatNavbar activePage={resolveChatActivePage(pathname, basePath)} onSearch={onSearch} />;
}

function ChatSidebarWithPathname({
  basePath,
  disableNavigation,
  onAction,
}: ChatSidebarWithPathnameProps) {
  const pathname = usePathname();
  const {threads} = useCortex();

  return (
    <ChatSidebar
      basePath={basePath}
      disableNavigation={disableNavigation}
      pathname={pathname ?? "/new"}
      threads={threads}
      onAction={onAction}
    />
  );
}

function ChatShellInner({
  basePath,
  children,
  disableNavigation,
}: {
  basePath: string;
  children: ReactNode;
  disableNavigation: boolean;
}) {
  const router = useRouter();
  const {threads} = useCortex();
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const handleSearch = useCallback(() => setIsSearchOpen(true), []);
  const onSearch = disableNavigation ? undefined : handleSearch;

  const navigate = useCallback(
    (href: string) => {
      if (disableNavigation) return;
      router.push(basePath + href);
    },
    [router, basePath, disableNavigation],
  );

  const handleNavAction = useCallback(
    (id: ChatNavItemId) => {
      if (disableNavigation) return;
      const item = CHAT_NAV_ITEMS.find((entry) => entry.id === id);

      if (item?.href) router.push(basePath + item.href);
    },
    [router, basePath, disableNavigation],
  );

  const handleThreadSelect = useCallback(
    (threadId: string) => {
      setIsSearchOpen(false);
      if (!disableNavigation) router.push(`${basePath}/${threadId}`);
    },
    [router, basePath, disableNavigation],
  );

  const handleSearchSelect = useCallback(
    (thread: ChatThread) => {
      handleThreadSelect(thread.id);
    },
    [handleThreadSelect],
  );

  useEffect(() => {
    if (disableNavigation) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
      const metaPressed = isMac ? event.metaKey : event.ctrlKey;

      if (metaPressed && (event.key === "k" || event.key === "K")) {
        event.preventDefault();
        setIsSearchOpen((open) => !open);
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [disableNavigation]);

  const defaultActivePage = useMemo(
    () => resolveChatActivePage(`${basePath}/new`, basePath),
    [basePath],
  );

  return (
    <AppLayout
      navigate={navigate}
      sidebarCollapsible="offcanvas"
      navbar={
        <Suspense fallback={<ChatNavbar activePage={defaultActivePage} onSearch={onSearch} />}>
          <ChatNavbarWithPathname basePath={basePath} onSearch={onSearch} />
        </Suspense>
      }
      sidebar={
        <Suspense
          fallback={
            <ChatSidebar
              basePath={basePath}
              disableNavigation={disableNavigation}
              pathname={`${basePath}/new`}
              threads={threads}
              onAction={handleNavAction}
            />
          }
        >
          <ChatSidebarWithPathname
            basePath={basePath}
            disableNavigation={disableNavigation}
            onAction={handleNavAction}
          />
        </Suspense>
      }
    >
      {children}
      <ChatSearchDialog
        isOpen={isSearchOpen}
        threads={threads}
        onOpenChange={setIsSearchOpen}
        onSelect={handleSearchSelect}
      />
    </AppLayout>
  );
}

export interface ChatShellProps {
  children: ReactNode;
  basePath?: string;
  disableNavigation?: boolean;
}

export function ChatShell({basePath = "", children, disableNavigation = false}: ChatShellProps) {
  // CortexProvider now lives in the root layout (src/app/layout.tsx) so routes
  // outside the (app) group — e.g. /login — share the same auth state.
  return (
    <ChatShellInner basePath={basePath} disableNavigation={disableNavigation}>
      {children}
    </ChatShellInner>
  );
}
