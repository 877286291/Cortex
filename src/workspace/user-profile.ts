import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import fssync from 'node:fs';

/**
 * Per-user profile stored as a single USER.md file in the user's workspace.
 *
 * Each user's long-term profile (位置/语言/称呼/偏好…) lives at
 * `<workspace root>/USER.md` — the same bind-mounted dir the user browses and
 * the agent's exec tool operates in, so it is visible, human-editable and
 * survives container rebuilds.
 *
 * File format:
 *   # 用户画像
 *
 *   > 该文件由 Cortex 自动维护……
 *
 *   | 项目 | 内容 |
 *   | --- | --- |
 *   | 位置 | 北京 |
 *
 * The table is the machine-managed part (upsert/delete rows). Any other lines
 * (hand-edited notes, extra sections) are preserved verbatim on writes.
 */

const BASE = process.env.CORTEX_WORKSPACE_DIR ?? path.join(os.homedir(), '.cortex', 'workspaces');
const FILE = 'USER.md';
const MAX_KEY_LEN = 20;
const MAX_VALUE_LEN = 200;
const MAX_FILE_BYTES = 64 * 1024;

/** Workspace root for a user (host bind path, no container needed). */
export function userProfilePath(userId: string): string {
  const root = path.join(BASE, userId);
  return path.join(root, FILE);
}

function header(): string {
  return (
    `# 用户画像\n\n` +
    `> 该文件由 Cortex 自动维护：记录用户告诉过我的长期信息（位置、语言、称呼、偏好等），跨会话保留。\n` +
    `> 可直接手工编辑：表格之外的内容会被保留，表格内的 | key | value | 行可增删改。\n\n` +
    `| 项目 | 内容 |\n| --- | --- |\n`
  );
}

function isRow(line: string): boolean {
  return /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/.test(line);
}

/** Parse the key/value table rows out of the file body (other lines untouched). */
export function parseFacts(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const line of text.split('\n')) {
    if (!isRow(line)) continue;
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (!m) continue;
    const k = m[1].trim();
    const v = m[2].trim();
    if (!k || k === '项目' || /^-+$/.test(k)) continue;
    out.push({ key: k, value: v });
  }
  return out;
}

function pipeSafe(v: string): string {
  return v.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

function render(facts: Array<{ key: string; value: string }>, foreign: string[]): string {
  const rows = facts.map((f) => `| ${f.key} | ${f.value} |`);
  return (
    header() +
    (rows.length ? rows.join('\n') + '\n' : '') +
    (foreign.length ? foreign.join('\n') + '\n' : '')
  );
}

function assertValidFactKey(key: string): string {
  const k = (key ?? '').trim();
  if (!k || k.length > MAX_KEY_LEN || !/^[\u4e00-\u9fa5a-zA-Z0-9_\-]+$/.test(k)) {
    throw new Error(`key 需为 1-${MAX_KEY_LEN} 位字母/数字/中文（如：位置、语言、偏好）`);
  }
  return k;
}

/** Read the profile: full text plus parsed facts. Missing file → empty header. */
export async function readProfile(
  userId: string,
): Promise<{ path: string; exists: boolean; content: string; facts: Array<{ key: string; value: string }> }> {
  const p = userProfilePath(userId);
  let text: string;
  try {
    const st = await fs.stat(p);
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`USER.md 过大（>${MAX_FILE_BYTES} 字节），暂不自动修改`);
    }
    text = await fs.readFile(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path: p, exists: false, content: header(), facts: [] };
    }
    throw e;
  }
  return { path: p, exists: true, content: text, facts: parseFacts(text) };
}

/**
 * Foreign (hand-edited, non-table) lines to preserve, minus the managed header
 * block. The managed header always sits at the very top and equals `header()`
 * exactly, so we strip only that leading block — any other lines (including a
 * user's own `>` note or a second `#` heading) are preserved verbatim.
 *
 * When the file doesn't exist yet, `content` is the synthetic header only —
 * there is no user content to preserve, so return [].
 */
function extractForeign(content: string, exists: boolean): string[] {
  if (!exists) return [];
  const head = header();
  // Strip the managed header when it's intact (the normal case). If the user
  // hand-edited the header lines, we keep them and rely on `render` to
  // re-add the managed header (a rare edge case; facts are always preserved).
  const body = content.startsWith(head) ? content.slice(head.length) : content;
  // Drop table rows (they are rebuilt from parseFacts) and trim edge blanks.
  const lines = body.split('\n').filter((l) => !isRow(l));
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

/** Upsert a fact row; keeps foreign (hand-edited) lines. replace=false + existing → no-op. */
export async function saveFact(
  userId: string,
  key: string,
  value: string,
  opts: { replace?: boolean } = {},
): Promise<{ key: string; value: string; changed: boolean; content: string }> {
  const k = assertValidFactKey(key);
  const v = (value ?? '').trim();
  if (!v) throw new Error('value 不能为空');
  if (v.length > MAX_VALUE_LEN) throw new Error(`value 过长（>${MAX_VALUE_LEN} 字）`);

  const cur = await readProfile(userId);
  const existing = cur.facts.find((f) => f.key === k);
  if (existing && existing.value === v) {
    return { key: k, value: v, changed: false, content: cur.content };
  }
  if (existing && opts.replace === false) {
    return { key: k, value: existing.value, changed: false, content: cur.content };
  }

  const foreign = extractForeign(cur.content, cur.exists);
  const facts = cur.facts.filter((f) => f.key !== k);
  if (existing) facts.unshift({ key: k, value: pipeSafe(v) });
  else facts.push({ key: k, value: pipeSafe(v) });

  const next = render(facts, foreign);
  await fs.mkdir(path.dirname(cur.path), { recursive: true });
  await fs.writeFile(cur.path, next, 'utf8');
  return { key: k, value: v, changed: true, content: next };
}

/** Remove a fact row. Returns changed=false when the key was not present. */
export async function deleteFact(
  userId: string,
  key: string,
): Promise<{ key: string; changed: boolean; content: string }> {
  const k = assertValidFactKey(key);
  const cur = await readProfile(userId);
  if (!cur.facts.some((f) => f.key === k)) {
    return { key: k, changed: false, content: cur.content };
  }
  const foreign = extractForeign(cur.content, cur.exists);
  const facts = cur.facts.filter((f) => f.key !== k);
  const next = render(facts, foreign);
  await fs.mkdir(path.dirname(cur.path), { recursive: true });
  await fs.writeFile(cur.path, next, 'utf8');
  return { key: k, changed: true, content: next };
}

/**
 * Synchronous read for prompt injection (composeInstructions' dynamicContext
 * is a sync callback). USER.md is tiny (<64KB), so a sync read per request is
 * cheap. Returns [] when the file is missing or unreadable.
 */
export function readFactsSync(userId: string): Array<{ key: string; value: string }> {
  try {
    const p = userProfilePath(userId);
    const st = fssync.statSync(p);
    if (st.size > MAX_FILE_BYTES) return [];
    return parseFacts(fssync.readFileSync(p, 'utf8'));
  } catch {
    return [];
  }
}
