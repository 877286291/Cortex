import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

/**
 * Per-user workspace file access for the agent's file tools (read / write /
 * edit / glob / grep). Operates on the host bind-mounted home dir — the same
 * dir the user browses and `exec` runs in — so no container round-trip is
 * needed (mirrors readWorkspaceFile / listTree).
 *
 * Safety: every path the model supplies is resolved against the workspace root
 * and rejected if it escapes (via `..` or an absolute path), so neither a model
 * nor a prompt-injected instruction can read/write another user's files. All
 * outputs are bounded so a single call stays cheap in context.
 */

const BASE =
  process.env.CORTEX_WORKSPACE_DIR ?? path.join(os.homedir(), '.cortex', 'workspaces');

export const MAX_READ_BYTES = 256 * 1024; // read: bytes we pull into memory
export const MAX_WRITE_BYTES = 1024 * 1024; // write: 1MB cap
export const MAX_GLOB_RESULTS = 200; // glob: files returned
export const WALK_LIMIT = 20_000; // glob/grep: max entries walked before truncating
export const MAX_GREP_MATCHES = 200; // grep: matches returned
const MAX_LINE_LEN = 400; // grep: per-line text returned

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.cache',
  '.npm',
  '.local',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  'dist',
  'build',
]);

/** Workspace host root for a user (strict id check, same rules as the container). */
export function workspaceRoot(userId: string): string {
  const s = (userId ?? '').trim().toLowerCase();
  if (!s || s.length > 32 || !/^[a-z0-9._-]+$/.test(s)) {
    throw new Error('invalid user id');
  }
  return path.join(BASE, s);
}

/**
 * Safely resolve a model-supplied workspace-relative path. Throws when the path
 * is absolute or escapes the workspace (via `..`). Returns the absolute host
 * path. Model paths are relative to the workspace root (/home/workspace).
 */
export function resolveInWorkspace(userId: string, relPath: string): string {
  const root = workspaceRoot(userId);
  const raw = (relPath ?? '').trim();
  // Absolute paths are rejected outright — the tools are workspace-relative, so
  // a leading "/" means the model mis-used the tool, not a path we should honor.
  if (raw.startsWith('/')) {
    throw new Error('path must be workspace-relative (no leading "/"), e.g. "src/app.py"');
  }
  const abs = path.resolve(root, raw.replace(/^\.\/+/, '').split('/').join(path.sep));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error('path escapes the workspace');
  }
  return abs;
}

/** Normalize an internal path to a workspace-relative, forward-slash string. */
export function toRelPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

/* ── read ───────────────────────────────────────────────────────────── */

export interface ReadResult {
  path: string;
  size: number;
  totalLines: number;
  startLine: number;
  content: string;
  truncated: boolean;
  notice?: string;
}

/**
 * Read a text file. Returns the whole file when it fits, else a bounded window
 * addressed by 1-based `offset` / `limit` lines (default: first page). Binary
 * files are detected and reported instead of dumped.
 */
export async function readTextFile(
  userId: string,
  relPath: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<ReadResult> {
  const abs = resolveInWorkspace(userId, relPath);
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new Error('not found (not a file)');

  if (st.size > MAX_READ_BYTES) {
    // Big file: pull only the first MAX_READ_BYTES, then page by lines.
    const handle = await fs.open(abs, 'r');
    try {
      const buf = Buffer.alloc(MAX_READ_BYTES);
      const { bytesRead } = await handle.read(buf, 0, MAX_READ_BYTES, 0);
      const raw = buf.subarray(0, bytesRead).toString('utf8');
      if (raw.includes('\0')) {
        return {
          path: relPath, size: st.size, totalLines: -1, startLine: 1,
          content: '', truncated: true, notice: '二进制文件，未读取',
        };
      }
      const lines = raw.split('\n');
      return pageLines(relPath, lines, st.size, opts, true);
    } finally {
      await handle.close();
    }
  }

  const buf = await fs.readFile(abs);
  if (buf.includes(0)) {
    return {
      path: relPath, size: st.size, totalLines: -1, startLine: 1,
      content: '', truncated: false, notice: '二进制文件，未读取',
    };
  }
  const lines = buf.toString('utf8').split('\n');
  return pageLines(relPath, lines, st.size, opts, false);
}

function pageLines(
  relPath: string,
  lines: string[],
  size: number,
  opts: { offset?: number; limit?: number },
  isHead: boolean,
): ReadResult {
  const totalLines = lines.length;
  const start = Math.max(1, opts.offset ?? 1);
  const limit = Math.max(1, opts.limit ?? 2000);
  const end = Math.min(totalLines, start + limit - 1);
  const slice = lines.slice(start - 1, end);
  // Number each line so the model can cite exact positions.
  const content = slice.map((l, i) => `${start + i}| ${l}`).join('\n');
  const truncated = end < totalLines;
  return {
    path: relPath, size, totalLines, startLine: start, content, truncated,
    notice: truncated
      ? `已显示第 ${start}–${end} 行，共 ${totalLines} 行${isHead ? '（文件超过单次读取上限，可用 offset/limit 翻页）' : ''}`
      : undefined,
  };
}

/* ── write ──────────────────────────────────────────────────────────── */

export async function writeTextFile(
  userId: string,
  relPath: string,
  content: string,
): Promise<{ path: string; bytes: number }> {
  const abs = resolveInWorkspace(userId, relPath);
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(`content too large (${bytes} bytes > ${MAX_WRITE_BYTES})`);
  }
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
  return { path: relPath, bytes };
}

/* ── edit (exact string replace) ────────────────────────────────────── */

function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = hay.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

export async function editTextFile(
  userId: string,
  relPath: string,
  oldString: string,
  newString: string,
  opts: { replaceAll?: boolean } = {},
): Promise<{ path: string; replacements: number }> {
  const abs = resolveInWorkspace(userId, relPath);
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new Error('not found (not a file)');
  if (st.size > MAX_READ_BYTES) throw new Error('file too large to edit via this tool');
  if (!oldString) throw new Error('old_string is empty');
  if (oldString === newString) throw new Error('old_string and new_string are identical');

  const text = await fs.readFile(abs, 'utf8');
  const count = countOccurrences(text, oldString);
  if (count === 0) throw new Error('old_string not found in file (check exact whitespace)');
  if (!opts.replaceAll && count > 1) {
    throw new Error(
      `old_string appears ${count} times; add surrounding context to make it unique, or set replace_all=true`,
    );
  }
  const next = opts.replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, newString);
  await fs.writeFile(abs, next, 'utf8');
  return { path: relPath, replacements: opts.replaceAll ? count : 1 };
}

/* ── glob / grep shared walk ────────────────────────────────────────── */

/** Convert a glob pattern to an anchored RegExp. Supports `**`, `*`, `?`. */
function globToRegExp(pattern: string): RegExp {
  const p = pattern.replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '/') {
      re += '/';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Walk the workspace collecting relative file paths (forward-slash, no dirs). */
async function walkFiles(root: string, out: string[], limit = WALK_LIMIT): Promise<boolean> {
  let truncated = false;
  const recurse = async (relDir: string, depth: number): Promise<void> => {
    if (out.length >= limit || depth > 16) {
      if (out.length >= limit) truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(path.join(root, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= limit) {
        truncated = true;
        return;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        await recurse(rel, depth + 1);
      } else if (e.isFile()) {
        out.push(relDir ? `${relDir}/${e.name}` : e.name);
      }
    }
  };
  await recurse('', 0);
  return truncated;
}

/* ── glob ───────────────────────────────────────────────────────────── */

export async function globFiles(
  userId: string,
  pattern: string,
): Promise<{ pattern: string; count: number; truncated: boolean; files: string[] }> {
  const root = workspaceRoot(userId);
  await fs.mkdir(root, { recursive: true });
  const re = globToRegExp(pattern);
  const all: string[] = [];
  const truncated = await walkFiles(root, all);
  const files = all.filter((p) => re.test(p)).sort();
  return { pattern, count: files.length, truncated, files: files.slice(0, MAX_GLOB_RESULTS) };
}

/* ── grep ───────────────────────────────────────────────────────────── */

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export async function grepFiles(
  userId: string,
  pattern: string,
  opts: {
    dir?: string;
    include?: string; // glob filter on file path, e.g. "*.py"
    caseSensitive?: boolean;
    maxMatches?: number;
  } = {},
): Promise<{ pattern: string; count: number; truncated: boolean; matches: GrepMatch[] }> {
  const root = workspaceRoot(userId);
  await fs.mkdir(root, { recursive: true });
  const re = new RegExp(pattern, opts.caseSensitive === false ? 'i' : 'm');
  const includeRe = opts.include ? globToRegExp(opts.include) : null;
  const cap = Math.max(1, Math.min(opts.maxMatches ?? MAX_GREP_MATCHES, MAX_GREP_MATCHES));

  const all: string[] = [];
  const walkTruncated = await walkFiles(root, all);
  const matches: GrepMatch[] = [];
  let fileTruncated = false;

  for (const rel of all) {
    if (matches.length >= cap) {
      fileTruncated = true;
      break;
    }
    if (includeRe && !includeRe.test(rel)) continue;
    const abs = path.join(root, rel);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      continue;
    }
    if (st.size > MAX_READ_BYTES) continue; // skip oversized files
    const buf = await fs.readFile(abs);
    if (buf.includes(0)) continue; // binary
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length && matches.length < cap; i++) {
      if (re.test(lines[i])) {
        matches.push({
          file: rel,
          line: i + 1,
          text: lines[i].trim().slice(0, MAX_LINE_LEN),
        });
      }
    }
  }
  return {
    pattern,
    count: matches.length,
    truncated: walkTruncated || fileTruncated,
    matches,
  };
}
