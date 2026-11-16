import type { ApiRoute, ContextWithMastra } from '@mastra/core/server';
import {
  AuthError,
  AUTH_COOKIE_NAME,
  registerUser,
  loginUser,
  logoutUser,
  userFromToken,
  type PublicUser,
} from './users';

/**
 * Auth HTTP routes (Hono-style handlers registered on the Mastra server):
 *   POST /auth/register   { username, password, name? } → 201 { user, token }
 *   POST /auth/login      { username, password }        → 200 { user, token }
 *   POST /auth/logout                                → 204
 *   GET  /auth/me                                  → 200 { user } | 401 { user: null }
 *
 * Sessions ride a `cortex_token` cookie (7 days). The token is also returned
 * in the response body so non-browser clients can use it directly.
 */

const COOKIE_PATH = `/; Path=/; Max-Age=${7 * 24 * 3600}; HttpOnly; SameSite=Lax`;

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

async function readJson(c: any): Promise<Record<string, unknown>> {
  try {
    const t = await c.req.text();
    if (!t) return {};
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    throw new AuthError('invalid json body', 400);
  }
}

function sessionCookie(c: any): string | undefined {
  try {
    const v = c.req.cookies?.get?.(AUTH_COOKIE_NAME);
    if (typeof v === 'string') return v;
  } catch {
    /* fall through */
  }
  const raw = c.req.header?.('cookie');
  if (!raw) return undefined;
  const m = raw.split(';').map((p: string) => p.trim()).find((p: string) => p.startsWith(AUTH_COOKIE_NAME + '='));
  return m ? decodeURIComponent(m.slice(AUTH_COOKIE_NAME.length + 1)) : undefined;
}

function me(c: any): PublicUser | null {
  return userFromToken(sessionCookie(c)) ?? null;
}

const registerRoute: ApiRoute = {
  path: '/auth/register',
  method: 'POST',
  handler: async (c: any) => {
    try {
      const body = await readJson(c);
      const { user, token } = registerUser(body as { username?: string; password?: string; name?: string });
      return json(
        201,
        { user, token },
        { 'set-cookie': `${AUTH_COOKIE_NAME}=${token}; ${COOKIE_PATH}` },
      );
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 500;
      const msg = e instanceof AuthError ? e.message : 'register failed';
      return json(status, { error: msg });
    }
  },
};

const loginRoute: ApiRoute = {
  path: '/auth/login',
  method: 'POST',
  handler: async (c: any) => {
    try {
      const body = await readJson(c);
      const { user, token } = loginUser(body as { username?: string; password?: string });
      return json(
        200,
        { user, token },
        { 'set-cookie': `${AUTH_COOKIE_NAME}=${token}; ${COOKIE_PATH}` },
      );
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 500;
      const msg = e instanceof AuthError ? e.message : 'login failed';
      return json(status, { error: msg });
    }
  },
};

const logoutRoute: ApiRoute = {
  path: '/auth/logout',
  method: 'POST',
  handler: async (c: any) => {
    logoutUser(sessionCookie(c));
    return new Response(null, {
      status: 204,
      headers: { 'set-cookie': `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` },
    });
  },
};

const meRoute: ApiRoute = {
  path: '/auth/me',
  method: 'GET',
  handler: async (c: any) => {
    const user = me(c);
    return user ? json(200, { user }) : json(401, { user: null });
  },
};

export const authRoutes: ApiRoute[] = [registerRoute, loginRoute, logoutRoute, meRoute];

/** Re-export for the workspace routes to reuse identity resolution. */
export type { ContextWithMastra };
