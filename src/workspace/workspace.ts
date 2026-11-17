import { execFile as execFileCb, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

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

/**
 * Workspace image. Built from `workspace.Dockerfile` (slim Debian + the tools
 * an agent needs: python3, curl, git, …). The image is *versioned* so a future
 * bump is detected on existing containers, which are then rebuilt with the new
 * image — without touching user data, since it lives on the host bind mount,
 * never in the container layer.
 *
 * Set `CORTEX_WS_IMAGE` to use a pre-built image tag instead of the local
 * Dockerfile (e.g. a registry mirror of the same image).
 */
const IMAGE_VERSION = process.env.CORTEX_WS_IMAGE_VERSION ?? 'v3';
const IMAGE = process.env.CORTEX_WS_IMAGE ?? `cortex-workspace:${IMAGE_VERSION}`;
/** Label stamped on containers so we can tell which image built them. */
const IMAGE_LABEL = 'cortex.workspace-image';
/** Absolute path to the Dockerfile that defines the workspace image. */
const WORKSPACE_DOCKERFILE = fileURLToPath(
  new URL('../../workspace.Dockerfile', import.meta.url),
);
/** Build context for `docker build` (the repo root; the Dockerfile lives there). */
const WORKSPACE_DOCKERFILE_CONTEXT = path.dirname(WORKSPACE_DOCKERFILE);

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

/**
 * Build the workspace image from the local Dockerfile. Idempotent &
 * cheap-to-skip: when `CORTEX_WS_IMAGE` points at a pre-built tag we don't
 * build (the user is expected to have it); with the default local Dockerfile
 * we build only when the image isn't present yet (checked by the caller).
 */
async function dockerBuild(): Promise<{ exit: number; stderr: string }> {
  // A pre-built image is used as-is; skip the local build step.
  if (process.env.CORTEX_WS_IMAGE) return { exit: 0, stderr: '' };
  const args = ['build', '-f', WORKSPACE_DOCKERFILE, '-t', IMAGE];
  // Optional mirror overrides for the build (e.g. CN deploys):
  //   CORTEX_WS_APT_MIRROR=aliyun  → apt pulls from mirrors.aliyun.com
  //   CORTEX_WS_PIP_INDEX=https://...  → pip mirror inside the image
  if (process.env.CORTEX_WS_APT_MIRROR) args.push('--build-arg', `APT_MIRROR=${process.env.CORTEX_WS_APT_MIRROR}`);
  if (process.env.CORTEX_WS_PIP_INDEX) {
    args.push('--build-arg', `PIP_INDEX_URL=${process.env.CORTEX_WS_PIP_INDEX}`);
  }
  args.push(WORKSPACE_DOCKERFILE_CONTEXT);
  const res = await docker(args, { timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });
  return { exit: res.exit, stderr: res.stderr };
}

/**
 * Read the `cortex.workspace-image` label stamped on a container.
 * Returns the version string, or null when the container is absent or
 * unlabelled (e.g. a legacy container built before labels were introduced).
 */
async function containerImageVersion(name: string): Promise<string | null> {
  const r = await docker([
    'inspect',
    '--format',
    `{{index .Config.Labels "${IMAGE_LABEL}"}}`,
    name,
  ]);
  if (r.exit !== 0) return null;
  const v = r.stdout.trim();
  return v ? v : null;
}

/**
 * Read the source path of the container's bind mount (its workspace home).
 * Returns null when the container has no bind mount (e.g. a legacy
 * session-era container) or when the container is absent. Used to confirm a
 * container is a *standard* per-user workspace before rebuilding it — we must
 * never repoint a container at the wrong host dir.
 */
async function containerBindSource(name: string): Promise<string | null> {
  const r = await docker([
    'inspect',
    '--format',
    '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}\n{{end}}{{end}}',
    name,
  ]);
  if (r.exit !== 0) return null;
  const s = r.stdout.trim();
  return s ? s : null;
}

/**
 * Make the workspace image available locally, de-duplicated globally so that
 * concurrent users never trigger two simultaneous builds/pulls of the same tag.
 * - `CORTEX_WS_IMAGE` set → pre-built tag; pull if not present.
 * - default → build from `workspace.Dockerfile` if not present.
 */
const imageCache = new Map<string, Promise<void>>();
async function ensureImage(): Promise<void> {
  const pending = imageCache.get(IMAGE);
  if (pending) return pending;
  const run = (async () => {
    const present = await docker(['image', 'inspect', IMAGE]);
    if (present.exit === 0) return; // already available
    if (process.env.CORTEX_WS_IMAGE) {
      const pull = await docker(['pull', IMAGE], { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
      if (pull.exit !== 0) throw new WorkspaceError(`failed to pull ${IMAGE}: ${pull.stderr}`);
      return;
    }
    const b = await dockerBuild();
    if (b.exit !== 0) throw new WorkspaceError(`failed to build ${IMAGE}: ${b.stderr}`);
  })();
  imageCache.set(IMAGE, run);
  try {
    await run;
  } catch (e) {
    imageCache.delete(IMAGE);
    throw e;
  }
}

/** Create the workspace container on the current image, stamped with its version label. */
async function createContainer(name: string, dir: string): Promise<void> {
  const create = await docker(
    [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      `${IMAGE_LABEL}=${IMAGE_VERSION}`,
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
}

/**
 * Rebuild a container on the current image. The bind-mounted home (`dir`) is
 * untouched, so every user file survives; only the ephemeral container layer
 * (OS + installed packages) is replaced. `docker stop` is idempotent.
 */
async function rebuildContainer(name: string, dir: string): Promise<void> {
  await docker(['stop', name], { timeout: 30_000 });
  const rm = await docker(['rm', name], { timeout: 30_000 });
  if (rm.exit !== 0) throw new WorkspaceError(`failed to remove old workspace container: ${rm.stderr}`);
  await createContainer(name, dir);
}

/** List all workspace container names (`cortex-ws-*`). */
async function listWorkspaceContainerNames(): Promise<string[]> {
  const r = await docker(['ps', '-a', '--filter', 'name=cortex-ws-', '--format', '{{.Names}}']);
  if (r.exit !== 0) return [];
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** In-memory de-dup so concurrent requests for the same user don't create two containers. */
const ensureCache = new Map<string, Promise<void>>();

/**
 * Ensure the user's workspace container exists, is on the current image
 * version, and is running.
 *
 *  - running on current version  → no-op (plus tool backfill for legacy imgs)
 *  - stopped on current version  → start
 *  - running/stopped on OLD version → rebuild on new image (files preserved:
 *    the home dir is a bind mount, never in the container layer)
 *  - missing                     → ensure image, then create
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

    const exists = await docker(['inspect', name]);
    if (exists.exit !== 0) {
      // Missing → ensure the image is available, then create the container.
      await ensureImage();
      await createContainer(name, dir);
      await migrateWorkspaceUser(name);
      return;
    }

    // Existing container: rebuild if it's on an old image (or unlabelled
    // legacy) — files survive via the bind mount; otherwise just start it.
    const stale = await rebuildIfStale(name, dir, IMAGE_VERSION);
    if (!stale) {
      const running =
        (await docker(['inspect', '--format', '{{.State.Running}}', name])).stdout.trim() === 'true';
      if (!running) {
        const started = await docker(['start', name], { timeout: 30_000 });
        if (started.exit !== 0)
          throw new WorkspaceError(`failed to start workspace: ${started.stderr}`);
      }
      await migrateWorkspaceUser(name); // idempotent
    }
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
 * Rebuild a container onto the target image version when its recorded
 * version differs (or when it predates labelling — `null`). The bind mount
 * is untouched, so the user's files survive; the old container layer is
 * replaced. Returns true when a rebuild happened (caller then skips the
 * start step, since createContainer leaves the container running).
 */
/**
 * Shared rebuild guard + action. Safety first: we only rebuild when the
 * container's bind source is exactly `dir` (our per-user home). A missing
 * bind, or one pointing elsewhere, means this container is NOT a standard
 * per-user workspace (e.g. a legacy session container) — repointing it would
 * orphan its data, so we refuse to rebuild and return the reason instead.
 */
async function doRebuild(
  name: string,
  dir: string,
  target: string,
): Promise<{ rebuilt: boolean; skip?: string }> {
  const ver = await containerImageVersion(name);
  if (ver === target) return { rebuilt: false };
  const bind = await containerBindSource(name);
  if (bind !== dir) {
    return { rebuilt: false, skip: `bind ${bind ?? 'missing'} ≠ expected ${dir}` };
  }
  await ensureImage();
  await rebuildContainer(name, dir);
  await migrateWorkspaceUser(name);
  return { rebuilt: true };
}

async function rebuildIfStale(name: string, dir: string, target: string): Promise<boolean> {
  const r = await doRebuild(name, dir, target);
  if (r.skip) {
    // An unexpected bind layout — don't silently start a container pointing at
    // the wrong dir; surface it so an operator can fix the env.
    console.warn(`[workspace] rebuild skipped for ${name}: ${r.skip}`);
  }
  return r.rebuilt;
}

/**
 * Upgrade a single user's workspace in place. Used by the admin endpoint and
 * by `ensureWorkspace` on version drift. Idempotent: already-current → no-op.
 * `dryRun` reports what would happen without mutating Docker state.
 */
export async function upgradeWorkspace(
  userId: string,
  opts: { dryRun?: boolean } = {},
): Promise<WorkspaceUpgradeResult> {
  const key = sanitizeUserId(userId);
  const name = containerName(key);
  const dir = hostDir(key);
  const ver = await containerImageVersion(name); // null → missing or unlabelled
  const from = ver;
  const to = IMAGE_VERSION;

  if (opts.dryRun) {
    // Read-only: report what a real upgrade would do, without touching Docker.
    const bind = await containerBindSource(name);
    return {
      user: key,
      from,
      to,
      rebuilt: false,
      skipped: bind !== dir ? `bind ${bind ?? 'missing'} ≠ expected ${dir}` : undefined,
    };
  }

  const r = await doRebuild(name, dir, to);
  if (r.skip) {
    return { user: key, from, to, rebuilt: false, skipped: r.skip };
  }
  if (r.rebuilt) {
    await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  }
  return { user: key, from, to, rebuilt: r.rebuilt };
}

/**
 * Upgrade every workspace container to the current image version.
 * Returns one line per container (missing containers are created on first
 * use, so only *existing* stale ones are rebuilt here).
 */
export interface WorkspaceUpgradeResult {
  user: string;
  from: string | null;
  to: string;
  rebuilt: boolean;
  /** Present when we intentionally did NOT rebuild (e.g. non-standard bind). */
  skipped?: string;
  error?: string;
}

export async function upgradeAllWorkspaces(
  opts: { dryRun?: boolean } = {},
): Promise<WorkspaceUpgradeResult[]> {
  const names = await listWorkspaceContainerNames();
  const out: WorkspaceUpgradeResult[] = [];
  for (const name of names) {
    const userId = name.startsWith('cortex-ws-') ? name.slice('cortex-ws-'.length) : name;
    try {
      const r = await upgradeWorkspace(userId, opts);
      out.push({
        user: r.user,
        from: r.from,
        to: r.to,
        rebuilt: r.rebuilt,
        skipped: r.skipped,
      });
    } catch (e) {
      out.push({
        user: userId,
        from: null,
        to: IMAGE_VERSION,
        rebuilt: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return out;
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
