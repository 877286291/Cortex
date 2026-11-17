import type { ApiRoute, ContextWithMastra } from '@mastra/core/server';
import type { RequestContext } from '@mastra/core/request-context';
import { timingSafeEqual } from 'node:crypto';
import {
  uploadFile,
  listFiles,
  listTree,
  readWorkspaceFile,
  execInWorkspace,
  upgradeAllWorkspaces,
  WorkspaceError,
  sanitizeUserId,
} from './workspace';
import { resolveIdentity } from '../auth/users';

/**
 * Resolve the acting user for a workspace route:
 *   1. authenticated session (`cortex_token` cookie)
 *   2. `:userId` path param (simple clients)
 */
function routeUserId(c: {
  req: {
    cookies?: { get: (k: string) => string | undefined };
    header?: (k: string) => string | undefined;
    param: (k: string) => string;
  };
}): string {
  const identity = resolveIdentity(c.req);
  if (identity.authenticated) return identity.userId;
  const param = c.req.param('userId');
  // "me" is a sentinel meaning "the acting user" (works for the demo fallback too)
  if (param === 'me' || !param) return identity.userId;
  try {
    return sanitizeUserId(String(param));
  } catch {
    return identity.userId;
  }
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * Upload endpoint: POST /workspace/:userId/files  (multipart form field `file`).
 * Stores the file into the user's workspace `uploads/` dir; visible in-container.
 */
const uploadRoute: ApiRoute = {
  path: '/workspace/:userId/files',
  method: 'POST',
  handler: async (c: any) => {
    try {
      const userId = routeUserId(c);
      const form = await c.req.parseBody();
      const file = form?.file;
      if (!file || typeof (file as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer !== 'function') {
        return json(400, { error: 'expected a multipart form field named "file"' });
      }
      const buf = Buffer.from(await (file as File).arrayBuffer());
      const name = typeof (file as File).name === 'string' ? (file as File).name : 'upload.bin';
      const { path: stored } = await uploadFile(userId, { filename: name, data: buf });
      return json(201, { ok: true, user: userId, path: stored, bytes: buf.length });
    } catch (e) {
      const msg = e instanceof WorkspaceError ? e.message : 'upload failed';
      return json(400, { error: msg });
    }
  },
};

/** List endpoint: GET /workspace/:userId/files */
const listRoute: ApiRoute = {
  path: '/workspace/:userId/files',
  method: 'GET',
  handler: async (c: any) => {
    try {
      const userId = routeUserId(c);
      const files = await listFiles(userId);
      return json(200, { user: userId, files });
    } catch (e) {
      const msg = e instanceof WorkspaceError ? e.message : 'list failed';
      return json(400, { error: msg });
    }
  },
};

/**
 * The tree / file / exec routes operate on the user's *own* container.
 * They must run against an authenticated session and must not fall back to
 * the anonymous `demo` identity — otherwise an unauthenticated caller could
 * browse files or run arbitrary commands in a workspace.
 */
function requireAuthUser(c: any): string {
  const identity = resolveIdentity(c.req);
  if (!identity.authenticated) {
    throw Object.assign(new Error('authentication required'), { status: 401 });
  }
  return identity.userId;
}

/** Directory tree: GET /workspace/:userId/tree?depth=n */
const treeRoute: ApiRoute = {
  path: '/workspace/:userId/tree',
  method: 'GET',
  handler: async (c: any) => {
    try {
      const userId = requireAuthUser(c);
      const depth = Number(c.req.query('depth')) || undefined;
      const { tree } = await listTree(userId, { depth });
      return json(200, { user: userId, tree });
    } catch (e: any) {
      const status = e?.status ?? (e instanceof WorkspaceError ? 400 : 500);
      return json(status, { error: e?.message ?? 'tree failed' });
    }
  },
};

/** File preview: GET /workspace/:userId/file?path=rel/path.txt */
const fileRoute: ApiRoute = {
  path: '/workspace/:userId/file',
  method: 'GET',
  handler: async (c: any) => {
    try {
      const userId = requireAuthUser(c);
      const rel = String(c.req.query('path') ?? '');
      const out = await readWorkspaceFile(userId, rel);
      return json(200, out);
    } catch (e: any) {
      const status = e?.status ?? (e instanceof WorkspaceError ? 400 : 500);
      return json(status, { error: e?.message ?? 'read failed' });
    }
  },
};

/**
 * Terminal exec: POST /workspace/:userId/exec  { command, timeoutMs? }
 * Runs the command inside the user's workspace container and returns the
 * ExecResult (stdout / stderr / exitCode / timedOut / durationMs).
 */
const execRoute: ApiRoute = {
  path: '/workspace/:userId/exec',
  method: 'POST',
  handler: async (c: any) => {
    try {
      const userId = requireAuthUser(c);
      const body = (await c.req.json().catch(() => ({}))) as {
        command?: string;
        timeoutMs?: number;
      };
      const result = await execInWorkspace(userId, {
        command: body.command ?? '',
        timeoutMs: body.timeoutMs,
      });
      return json(200, result);
    } catch (e: any) {
      const status = e?.status ?? (e instanceof WorkspaceError ? 400 : 500);
      return json(status, { error: e?.message ?? 'exec failed' });
    }
  },
};

/**
 * Admin guard for workspace-management endpoints. Requires the static
 * `CORTEX_ADMIN_TOKEN` (set via env) to match the `x-admin-token` header.
 * There is no "admin" user in the user table, so this token is the gate.
 */
function requireAdminToken(c: any): void {
  const expected = process.env.CORTEX_ADMIN_TOKEN ?? '';
  if (!expected) {
    throw Object.assign(new Error('admin token not configured (set CORTEX_ADMIN_TOKEN)'), {
      status: 503,
    });
  }
  const got = c.req.header?.('x-admin-token') ?? c.req.headers?.get?.('x-admin-token') ?? '';
  const a = Buffer.from(String(got));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw Object.assign(new Error('invalid admin token'), { status: 401 });
  }
}

/**
 * Bulk workspace upgrade: rebuilds every existing workspace container onto
 * the current image version. Files survive because each user's home is a
 * host bind mount, never part of the container layer.
 *   POST /admin/workspace/upgrade   { dryRun?: boolean }
 */
const adminUpgradeRoute: ApiRoute = {
  path: '/admin/workspace/upgrade',
  method: 'POST',
  handler: async (c: any) => {
    try {
      requireAdminToken(c);
      const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
      const results = await upgradeAllWorkspaces({ dryRun: body.dryRun === true });
      return json(200, {
        ok: true,
        currentVersion: process.env.CORTEX_WS_IMAGE_VERSION ?? 'v3',
        dryRun: body.dryRun === true,
        results,
      });
    } catch (e: any) {
      const status = e?.status ?? 500;
      return json(status, { error: e?.message ?? 'upgrade failed' });
    }
  },
};

export const workspaceRoutes: ApiRoute[] = [
  uploadRoute,
  listRoute,
  treeRoute,
  fileRoute,
  execRoute,
  adminUpgradeRoute,
];
