import {NextResponse} from "next/server";
import type {NextRequest} from "next/server";

import {SESSION_COOKIE} from "./lib/session-cookie";

const LOGIN_PATH = "/login";

// API/proxied paths are handled by the backend's own 401 responses — never
// redirect a fetch() call to the login page.
const API_PREFIXES = ["/auth/", "/agent/", "/copilotkit", "/workspace/"];

export function proxy(request: NextRequest) {
  const {pathname} = request.nextUrl;

  if (pathname === LOGIN_PATH || API_PREFIXES.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    const url = new URL(LOGIN_PATH, request.url);
    if (pathname !== "/") url.searchParams.set("from", pathname);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
