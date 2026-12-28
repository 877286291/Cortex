import {NextResponse} from "next/server";
import type {NextRequest} from "next/server";

// Same name as config.AUTH_COOKIE_NAME in the backend.
const SESSION_COOKIE = "cortex_token";
const LOGIN_PATH = "/login";

// API/proxied paths are handled by the backend's own 401 responses — never
// redirect a fetch() call to the login page.
const API_PREFIXES = ["/auth/", "/agent/", "/copilotkit", "/workspace/"];

export function proxy(request: NextRequest) {
  const {pathname} = request.nextUrl;

  if (pathname === LOGIN_PATH || API_PREFIXES.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  if (!request.cookies.get(SESSION_COOKIE)) {
    const url = new URL(LOGIN_PATH, request.url);
    if (pathname !== "/") url.searchParams.set("from", pathname);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
