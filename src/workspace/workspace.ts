import { execFile as execFileCb } from 'node:child_process';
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
const WORKDIR = '/home/workspace';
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
    // Bind-mount host dir must exist before the container mounts it.
    await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });

    const state = await docker(['inspect', '--format', '{{.State.Running}}', name]);
    if (state.exit === 0) {
      if (state.stdout.trim() === 'true') return; // already running
      const started = await docker(['start', name], { timeout: 30_000 });
      if (started.exit !== 0) throw new WorkspaceError(`failed to start workspace: ${started.stderr}`);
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

  const res = await docker(
    ['exec', '-w', WORKDIR, name, 'timeout', String(secs), 'bash', '-lc', command],
    { timeout: t + 5_000, maxBuffer: MAX_BUFFER },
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
