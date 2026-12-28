"use client";

import {useRouter} from "next/navigation";
import {useEffect, type ReactNode} from "react";

import {useCortex} from "../lib/cortex-context";

/**
 * Auth guard for the (app) route group. The server proxy already bounces
 * requests without a session cookie to /login, so this only covers a session
 * that goes invalid mid-page (expired/revoked): /auth/me answers 401 and we
 * redirect.
 *
 * Children are ALWAYS rendered — Next 16's instant-navigation validation
 * requires the route segment to stay in the render tree (a layout that
 * conditionally skips {children} drops the segment). Instead of withholding
 * the UI we overlay it until the session is confirmed; unauthenticated users
 * never get past the proxy anyway, and the app's data calls 401 without a
 * valid session.
 */
export function AuthGate({children}: {children: ReactNode}) {
  const router = useRouter();
  const {user, authReady, authUnavailable, retryAuth} = useCortex();

  useEffect(() => {
    if (authReady && !user) {
      const path = window.location.pathname;
      const from = path === "/" ? "" : `?from=${encodeURIComponent(path)}`;
      router.replace(`/login${from}`);
    }
  }, [authReady, user, router]);

  return (
    <>
      {children}
      {!authReady || !user ? (
        <div
          aria-busy={!authUnavailable}
          className="bg-background text-muted fixed inset-0 z-[100] flex items-center justify-center"
        >
          {authUnavailable ? (
            <div className="space-y-4 text-center" role="alert">
              <p className="text-foreground font-medium">暂时无法确认登录状态</p>
              <button type="button" className="cortex-primary" onClick={retryAuth}>重新连接</button>
            </div>
          ) : (
            <span className="animate-pulse text-sm">正在检查登录状态…</span>
          )}
        </div>
      ) : null}
    </>
  );
}
