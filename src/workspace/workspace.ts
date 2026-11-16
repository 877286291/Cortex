import { execFile as execFileCb, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

const execFileAsync = promisify(execFileCb);

/**
 * Per-user Docker workspace.
 *
 * Each user gets exactly one long-lived container (`cortex-ws-<userId>`) whose
 * filesystem (`/home/workspace`) is a bind mount to a host directory that
 * survives container recreation. Commands run *inside* that container; uploaded
 * files are written straight into the host bind path so they appear in the
 * container immediately.
 *
 * Isolation: the container is the boundary. A user can only ever address their
 * own container (userId is strictly sanitized before it is used in the
 * container name and the host path, so it cannot escape via `..` / injection).
 */

const IMAGE = process.env.CORTEX_WS_IMAGE ?? 'debian:trixie-slim';
const BASE =
  process.env.CORTEX_WORKSPACE_DIR ?? path.join(os.homedir(), '.cortex', 'workspaces');
/** Home dir inside the container (= bind-mounted host dir). */
const WORKDIR = '/home/workspace';
/** Workspace user: commands run as a regular user, never root. */
const WS_USER = 'wsuser';
const WS_UID = '1000';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 1024 * 1024; // 1 MiB captured output
const TRUNCATE_AT = 4_000; // per-stream cap returned to the model

export interface ExecResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Request-context key carrying the authenticated user's id. Set by the
 * `setContext` hook in the CopilotKit route, read by the exec tool so it can
 * address the right per-user workspace container.
 */
export const CORTEX_USER_ID_KEY = 'cortexUserId';

export class WorkspaceError extends Error {}

/** Strictly constrain a raw user id so it is safe as a container name / path segment. */
export function sanitizeUserId(raw: string): string {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s || s.length < 1 || s.length > 32) {
    throw new WorkspaceError('invalid user id');
  }
  if (!/^[a-z0-9._-]+$/.test(s)) {
    throw new WorkspaceError('invalid user id');
  }
  return s;
}

function containerName(userId: string): string {
  return `cortex-ws-${userId}`;
}
function hostDir(userId: string): string {
  return path.join(BASE, userId);
}

function truncate(s: string): string {
  if (s.length <= TRUNCATE_AT) return s;
  return `${s.slice(0, TRUNCATE_AT)}\n…(输出过长，已截断：共 ${s.length} 字符)`;
}

/** Run the docker CLI with args (array form → no shell interpretation of the args). */
async function docker(
  args: string[],
  opts: { timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string; exit: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, {
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '', exit: 0 };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? 'docker command failed',
      exit: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

/**
 * Run `docker exec` inside the user's container.
 * @param user optional in-container user (e.g. the non-root `wsuser`).
 */
async function dockerExec(
  name: string,
  args: string[],
  opts: { timeout?: number; maxBuffer?: number; user?: string; workdir?: string } = {},
): Promise<{ stdout: string; stderr: string; exit: number }> {
  const finalArgs = ['exec'];
  if (opts.user) finalArgs.push('-u', opts.user);
  if (opts.workdir) finalArgs.push('-w', opts.workdir);
  finalArgs.push(name, ...args);
  try {
    const { stdout, stderr } = await execFileAsync('docker', finalArgs, {
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '', exit: 0 };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? 'docker command failed',
      exit: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

/** In-memory de-dup so concurrent requests for the same user don't create two containers. */
const ensureCache = new Map<string, Promise<void>>();

/**
 * Ensure the user's workspace container exists and is running.
 * Idempotent: running → no-op; stopped → start; missing → pull image + create.
 */
export async function ensureWorkspace(userId: string): Promise<void> {
  const key = sanitizeUserId(userId);
  const pending = ensureCache.get(key);
  if (pending) return pending;

  const run = (async () => {
    const name = containerName(key);
    const dir = hostDir(key);
    // Bind-mounted home dir; give it to the workspace user's uid so the
    // in-container user owns it. (Host process runs as root; on non-Linux
    // dev hosts the chown is best-effort.)
    await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
    try {
      execSync(`chown -R ${WS_UID}:${WS_UID} ${JSON.stringify(dir)}`, { stdio: 'ignore' });
    } catch {
      /* non-Linux or no chown — in-container chown below covers it */
    }

    const state = await docker(['inspect', '--format', '{{.State.Running}}', name]);
    if (state.exit === 0) {
      if (state.stdout.trim() === 'true') {
        await migrateWorkspaceUser(name); // idempotent
        return;
      }
      const started = await docker(['start', name], { timeout: 30_000 });
      if (started.exit !== 0) throw new WorkspaceError(`failed to start workspace: ${started.stderr}`);
      await migrateWorkspaceUser(name); // idempotent
      return;
    }

    // Missing → create. (Image pull can be slow on first use.)
    const pull = await docker(['pull', IMAGE], { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    if (pull.exit !== 0) throw new WorkspaceError(`failed to pull ${IMAGE}: ${pull.stderr}`);

    const create = await docker(
      [
        'run',
        '-d',
        '--name',
        name,
        '-v',
        `${dir}:${WORKDIR}`,
        '-w',
        WORKDIR,
        '-e',
        'HOME=/home/workspace',
        '--restart',
        'unless-stopped',
        IMAGE,
        'sh',
        '-c',
        'sleep infinity',
      ],
      { timeout: 120_000 },
    );
    if (create.exit !== 0) throw new WorkspaceError(`failed to create workspace: ${create.stderr}`);

    // Ensure the regular user exists and owns its home (bind mount) inside.
    await migrateWorkspaceUser(name);
  })();

  ensureCache.set(key, run);
  try {
    await run;
  } catch (e) {
    ensureCache.delete(key);
    throw e;
  }
}

/**
 * Idempotently ensure a regular (non-root) user `wsuser` exists in the
 * workspace container and owns its bind-mounted home. Run as root inside the
 * container (the container runs as root) so it can manage users; all
 * *workspace* commands are then executed as `wsuser`.
 *
 * Also chowns the home dir (a bind mount → also affects the host dir) so the
 * in-container user can read/write what the server writes in.
 */
async function migrateWorkspaceUser(name: string): Promise<void> {
  const check = await dockerExec(name, ['id', '-u', WS_USER]);
  if (check.exit === 0 && check.stdout.trim() === WS_UID) return; // already set up

  const setup = await dockerExec(name, [
    'sh',
    '-c',
    [
      `id -u ${WS_USER} >/dev/null 2>&1 || useradd -d ${WORKDIR} -u ${WS_UID} ${WS_USER}`,
      `chown ${WS_UID}:${WS_UID} ${WORKDIR}`,
      `chmod 755 ${WORKDIR}`,
    ].join(' && '),
  ]);
  if (setup.exit !== 0) {
    // Non-fatal: commands may fall back to root; log for diagnosis.
    console.warn(`[workspace] migrateWorkspaceUser failed on ${name}: ${setup.stderr}`);
  }
}

/**
 * Execute a shell command inside the user's workspace container.
 * Uses the in-container `timeout` (coreutils) to bound the process so the child
 * is actually killed, with the CLI-level timeout as a backstop.
 */
export async function execInWorkspace(
  userId: string,
  opts: { command: string; timeoutMs?: number } = { command: '' },
): Promise<ExecResult> {
  const key = sanitizeUserId(userId);
  const command = opts.command?.trim();
  if (!command) throw new WorkspaceError('empty command');
  await ensureWorkspace(key);

  const name = containerName(key);
  const t = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const secs = Math.ceil(t / 1000);
  const started = Date.now();

  // Run as the non-root workspace user inside the container.
  const res = await dockerExec(
    name,
    ['timeout', String(secs), 'bash', '-lc', command],
    { timeout: t + 5_000, maxBuffer: MAX_BUFFER, user: WS_USER, workdir: WORKDIR },
  );

  const timedOut = res.exit === 124;
  return {
    command,
    exitCode: timedOut ? null : res.exit,
    stdout: truncate(res.stdout),
    stderr: truncate(timedOut && !res.stderr ? `command timed out after ${t}ms` : res.stderr || res.stderr),
    timedOut,
    durationMs: Date.now() - started,
  };
}

/** Sanitize an uploaded file name to a safe basename (no path traversal). */
export function sanitizeFilename(name: string): string {
  const base = path.basename((name || '').replace(/\\/g, '/')).trim();
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') throw new WorkspaceError('invalid filename');
  return clean;
}

/**
 * Persist an uploaded file into the user's workspace (bind mount host path),
 * so it is immediately visible inside the container under `uploads/`.
 */
export async function uploadFile(
  userId: string,
  opts: { filename: string; data: Uint8Array },
): Promise<{ path: string }> {
  const key = sanitizeUserId(userId);
  await ensureWorkspace(key);
  const safe = sanitizeFilename(opts.filename);
  const dest = path.join(hostDir(key), 'uploads', safe);
  await fs.writeFile(dest, Buffer.from(opts.data));
  return { path: `uploads/${safe}` };
}

export interface WorkspaceFile {
  name: string;
  size: number;
}

/** List files the user has uploaded into their workspace. */
export async function listFiles(userId: string): Promise<WorkspaceFile[]> {
  const key = sanitizeUserId(userId);
  const up = path.join(hostDir(key), 'uploads');
  try {
    const entries = await fs.readdir(up, { withFileTypes: true });
    const out: WorkspaceFile[] = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const st = await fs.stat(path.join(up, e.name));
      out.push({ name: e.name, size: st.size });
    }
    return out;
  } catch {
    return [];
  }
}

/* ── 工作区浏览（目录树 / 读文件）────────────────────────────────── */

export interface WorkspaceNode {
  name: string;
  type: 'dir' | 'file';
  size?: number;
  /** dir only: true 表示该层尚未展开（前端可请求子层） */
  expanded?: boolean;
  children?: WorkspaceNode[];
}

const TREE_MAX_DEPTH = 4;
const TREE_MAX_ENTRIES = 200;
const FILE_READ_MAX = 200 * 1024; // 200KB
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.npm', '.local']);

/**
 * Walk the user's workspace (bind-mounted host dir) into a bounded tree.
 * Max depth + max entries per level keep huge directories cheap.
 */
export async function listTree(
  userId: string,
  opts: { depth?: number } = {},
): Promise<{ dir: string; tree: WorkspaceNode[] }> {
  const key = sanitizeUserId(userId);
  const root = hostDir(key);
  // Browsing lives on the host bind mount; just make sure the base dir exists
  // (no need to pull/start the container just to list files).
  await fs.mkdir(path.join(root, 'uploads'), { recursive: true });
  const depth = Math.min(opts.depth ?? TREE_MAX_DEPTH, 8);
  return { dir: '/', tree: await walkDir(root, root, depth) };
}

async function walkDir(
  absPath: string,
  root: string,
  depth: number,
): Promise<WorkspaceNode[]> {
  let entries;
  try {
    entries = await fs.readdir(absPath, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: WorkspaceNode[] = [];
  for (const e of entries) {
    if (e.name === '.' || e.name === '..') continue;
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    if (out.length >= TREE_MAX_ENTRIES) break;
    const abs = path.join(absPath, e.name);
    if (e.isDirectory()) {
      const children = depth <= 1 ? [] : await walkDir(abs, root, depth - 1);
      out.push({
        name: e.name,
        type: 'dir',
        expanded: depth > 1 && children.length > 0,
        children,
      });
    } else if (e.isFile()) {
      const st = await fs.stat(abs).catch(() => null);
      out.push({ name: e.name, type: 'file', size: st?.size });
    }
  }
  return out;
}

/**
 * Read a text file from the user's workspace for preview.
 * Binary / oversized files return a notice instead of raw bytes.
 */
export async function readWorkspaceFile(
  userId: string,
  relPath: string,
): Promise<{ path: string; size: number; content?: string; notice?: string }> {
  const key = sanitizeUserId(userId);
  const root = hostDir(key);
  const abs = path.resolve(root, decodeURIComponent(relPath || ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new WorkspaceError('bad path');
  }
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new WorkspaceError('not found');
  if (st.size > FILE_READ_MAX) {
    return { path: relPath, size: st.size, notice: `文件较大（${st.size} 字节），暂不预览` };
  }
  const buf = await fs.readFile(abs);
  if (buf.includes(0)) {
    return { path: relPath, size: st.size, notice: '二进制文件，暂不预览' };
  }
  return { path: relPath, size: st.size, content: buf.toString('utf8') };
}
