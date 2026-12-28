"use client";

import type {ChatNavItemId, ChatThread} from "../data/chat";
import type {ReactNode} from "react";

import {AppLayout} from "@heroui-pro/react";
import {usePathname, useRouter} from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import {CHAT_NAV_ITEMS, resolveChatActivePage} from "../data/chat";
import {projectAt} from "../lib/projects";
import {useCortex} from "../lib/cortex-context";
import {useWorkspaceIndex, WorkspaceIndexContext} from "../lib/workspace-refs";
import {WorkspacePreviewContext, type OpenWorkspacePreview} from "../lib/workspace-preview";

import {ChatNavbar} from "./chat-navbar";
import {ChatSearchDialog} from "./chat-search-dialog";
import {ChatSidebar} from "./chat-sidebar";
import {useWorkspace, WorkspaceTreePanel} from "./workspace-tree";

/** localStorage key for the user-adjusted workspace panel width. */
const ASIDE_WIDTH_KEY = "cortex:aside-width";
const ASIDE_WIDTH_DEFAULT = "44%";
const ASIDE_WIDTH_MIN = 220;
/**
 * The width observer auto-saves the panel width on every load, so sessions
 * from before the default was widened carry "320px" in localStorage and
 * would keep the old size forever. Treat the legacy default as "never
 * resized" so those sessions get the new default, while a deliberately
 * dragged width is preserved.
 */
const ASIDE_WIDTH_LEGACY_DEFAULT = "320px";
/**
 * Drag bounds: the min stays a fixed px, the max is a percentage of the
 * layout row so the workspace panel can grow large on wide screens
 * (react-resizable-panels converts numbers to `%` and clamps on init).
 */
const ASIDE_MAX_PCT = 60;

/**
 * Read the saved workspace width (client-only). Falls back to the default on
 * the server so the first paint never depends on localStorage.
 */
function readSavedAsideWidth(): string {
  if (typeof window === "undefined") return ASIDE_WIDTH_DEFAULT;
  try {
    const raw = window.localStorage.getItem(ASIDE_WIDTH_KEY);
    // Never-resized sessions from before the widening — apply the new default.
    if (raw === ASIDE_WIDTH_LEGACY_DEFAULT) return ASIDE_WIDTH_DEFAULT;
    const match = raw?.match(/^(\d+)px$/);
    if (match) {
      const px = Number(match[1]);
      // The live max is a percentage of the current viewport; reject only
      // values that would overshoot it on *this* screen (the library would
      // clamp anyway, but falling back to the default is cleaner).
      const maxPx = Math.max(ASIDE_WIDTH_MIN, Math.round(window.innerWidth * (ASIDE_MAX_PCT / 100)));
      if (px >= ASIDE_WIDTH_MIN && px <= maxPx) return `${px}px`;
    }
  } catch {
    // storage unavailable — fall through to the default
  }
  return ASIDE_WIDTH_DEFAULT;
}

/**
 * The width is a one-shot read: we only want the value captured at load time
 * (to seed the resizable group), not live updates while the user drags — a
 * re-render mid-drag would fight the library's own layout state.
 */
function subscribeNoop(): () => void {
  return () => {};
}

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
  defaultAsideOpen,
  disableNavigation,
}: {
  basePath: string;
  children: ReactNode;
  defaultAsideOpen: boolean;
  disableNavigation: boolean;
}) {
  const router = useRouter();
  const {threads} = useCortex();
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  // Workspace panel state, owned here (above AppLayout) so aside remounts
  // on responsive breakpoint changes don't lose tabs/terminal/preview state.
  const ws = useWorkspace();
  const index = useWorkspaceIndex(ws.scope);
  // Bridge the workspace preview panel into the routed page content: chat
  // messages render a clickable list of the files a reply wrote/edited, and
  // clicking one opens it in the preview aside. ChatShell owns the workspace
  // state, so the opener travels via context instead of prop-drilling through
  // the page. `chat` scopes the preview to the current route (the workspace
  // hook closes it when the route changes).
  const pathname = usePathname();
  const wsOpenPreview = ws.openPreview;
  const openWorkspacePreview = useCallback<OpenWorkspacePreview>(
    (path, revision) => wsOpenPreview(path, pathname, revision),
    [wsOpenPreview, pathname],
  );
  // The saved width must NOT be used during SSR or the hydration render: RAC
  // renders defaultSize as inline `flex-basis` before group init, so a
  // client-only value would mismatch the server HTML (hydration error).
  // Apply it post-mount via a one-time remount of the layout — RAC applies
  // defaultSize at group initialization only, so a later prop change alone
  // would be ignored. (Panel state lives in useWorkspace above, so the
  // remount is safe.)
  // Capture this once. Reading localStorage on every render would pick up
  // ResizeObserver writes and remount AppLayout on the next interaction,
  // collapsing the workspace and discarding unsaved input.
  const [initialAsideWidth] = useState(readSavedAsideWidth);
  const asideDefaultSize = useSyncExternalStore(
    subscribeNoop,
    () => initialAsideWidth,
    () => ASIDE_WIDTH_DEFAULT,
  );
  // A panel first mounted collapsed expands to its minimum. Seed that
  // first expansion with the preferred size, then allow normal dragging.
  const [hasExpanded, setHasExpanded] = useState(defaultAsideOpen);
  const handleSearch = useCallback(() => setIsSearchOpen(true), []);
  const onSearch = disableNavigation ? undefined : handleSearch;

  // Persist the user-adjusted workspace width (the library's built-in autoSave
  // fails to restore under SSR, so we track the panel width ourselves).
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(".app-layout__aside-panel");
    if (!el) return;
    let timer: number | undefined;
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      if (width < ASIDE_WIDTH_MIN) return; // collapsed or mid-transition
      setHasExpanded(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        try {
          window.localStorage.setItem(ASIDE_WIDTH_KEY, `${width}px`);
        } catch {
          // ignore storage errors
        }
      }, 400);
    });
    observer.observe(el);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
    // The observed element is replaced when hydration applies a saved width.
  }, [asideDefaultSize]);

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
      key={asideDefaultSize}
      navigate={navigate}
      scrollMode="content"
      sidebarCollapsible="offcanvas"
      aside={
        <Suspense fallback={null}>
          <WorkspaceTreePanel ws={ws} />
        </Suspense>
      }
      asideMobile="sheet"
      asideResizable
      asideDefaultSize={asideDefaultSize}
      asideMinSize={hasExpanded ? `${ASIDE_WIDTH_MIN}px` : asideDefaultSize}
      asideMaxSize={ASIDE_MAX_PCT}
      asideToggleShortcut="mod+shift+b"
      defaultAsideOpen={defaultAsideOpen}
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
      <WorkspacePreviewContext.Provider value={openWorkspacePreview}>
        <WorkspaceIndexContext.Provider value={index}>{children}</WorkspaceIndexContext.Provider>
      </WorkspacePreviewContext.Provider>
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
  /**
   * Initial open state of the workspace (aside) panel. Collapsed by default;
   * the (app) layout feeds in the user's persisted choice from the
   * `aside_state` cookie that AppLayout writes on every toggle.
   */
  defaultAsideOpen?: boolean;
}

export function ChatShell({
  basePath = "",
  children,
  defaultAsideOpen = false,
  disableNavigation = false,
}: ChatShellProps) {
  const workspace = projectAt(usePathname());
  // CortexProvider now lives in the root layout (src/app/layout.tsx) so routes
  // outside the (app) group — e.g. /login — share the same auth state.
  return (
    <ChatShellInner
      key={workspace ?? "personal"}
      basePath={basePath}
      defaultAsideOpen={defaultAsideOpen}
      disableNavigation={disableNavigation}
    >
      {children}
    </ChatShellInner>
  );
}
