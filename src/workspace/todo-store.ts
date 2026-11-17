import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

/**
 * Per-user TODO list stored as TODO.md in the user's workspace — the same
 * bind-mounted dir as USER.md, so the list is visible in the file browser,
 * human-editable, and survives container rebuilds.
 *
 * File format (machine-managed; hand edits with the same line format are
 * respected):
 *   # 当前任务 TODO
 *
 *   > 该文件由 Cortex 自动维护……
 *
 *   - [ ] 待办步骤
 *   - [/] 进行中的步骤
 *   - [x] 已完成步骤
 */

const BASE = process.env.CORTEX_WORKSPACE_DIR ?? path.join(os.homedir(), '.cortex', 'workspaces');
const FILE = 'TODO.md';
const MAX_ITEMS = 20;
const MAX_ITEM_LEN = 200;

export type TodoStatus = 'pending' | 'in_progress' | 'done';
export interface Todo {
  text: string;
  status: TodoStatus;
}

export function todoPath(userId: string): string {
  return path.join(BASE, userId, FILE);
}

const STATUS_MARK: Record<TodoStatus, string> = {
  pending: ' ',
  in_progress: '/',
  done: 'x',
};

function header(): string {
  return (
    `# 当前任务 TODO\n\n` +
    `> 该文件由 Cortex 自动维护：把复杂任务拆成的步骤清单，随执行勾选更新。\n` +
    `> 可直接手工编辑：保持 "- [ ] / - [/] / - [x]" 行格式即可被识别。\n\n`
  );
}

/** Parse checklist lines; all other lines are ignored (render() drops them). */
export function parseTodos(text: string): Todo[] {
  const out: Todo[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^-\s*\[( |\/|x|X)\]\s*(.+?)\s*$/);
    if (!m) continue;
    const status: TodoStatus =
      m[1] === 'x' || m[1] === 'X' ? 'done' : m[1] === '/' ? 'in_progress' : 'pending';
    out.push({ text: m[2].trim(), status });
  }
  return out;
}

function render(todos: Todo[]): string {
  const lines = todos.map((t) => `- [${STATUS_MARK[t.status]}] ${t.text}`);
  return header() + (lines.length ? lines.join('\n') + '\n' : '');
}

export async function readTodos(userId: string): Promise<{ path: string; todos: Todo[] }> {
  const p = todoPath(userId);
  try {
    const text = await fs.readFile(p, 'utf8');
    return { path: p, todos: parseTodos(text) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { path: p, todos: [] };
    throw e;
  }
}

export async function writeTodos(userId: string, todos: Todo[]): Promise<string> {
  const p = todoPath(userId);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, render(todos), 'utf8');
  return p;
}

function assertItemLen(t: string): string {
  const s = t.trim();
  if (!s) throw new Error('步骤不能为空');
  if (s.length > MAX_ITEM_LEN) throw new Error(`步骤过长（>${MAX_ITEM_LEN} 字），请拆分`);
  return s;
}

/** Replace the whole list (starting a new complex task). */
export async function createTodos(userId: string, items: string[]): Promise<Todo[]> {
  if (!items.length) throw new Error('create 至少需要 1 个步骤');
  if (items.length > MAX_ITEMS) throw new Error(`最多 ${MAX_ITEMS} 个步骤`);
  const todos = items.map((t) => ({ text: assertItemLen(t), status: 'pending' as TodoStatus }));
  await writeTodos(userId, todos);
  return todos;
}

export async function addTodo(userId: string, text: string): Promise<Todo[]> {
  const { todos } = await readTodos(userId);
  if (todos.length >= MAX_ITEMS) throw new Error(`最多 ${MAX_ITEMS} 个步骤`);
  todos.push({ text: assertItemLen(text), status: 'pending' });
  await writeTodos(userId, todos);
  return todos;
}

/** 1-based index. Update text and/or status of one item. */
export async function updateTodo(
  userId: string,
  index: number,
  opts: { text?: string; status?: TodoStatus },
): Promise<Todo[]> {
  const { todos } = await readTodos(userId);
  const i = index - 1;
  if (i < 0 || i >= todos.length) {
    throw new Error(`没有第 ${index} 步（当前共 ${todos.length} 步，index 从 1 开始）`);
  }
  if (opts.text !== undefined) todos[i].text = assertItemLen(opts.text);
  if (opts.status !== undefined) todos[i].status = opts.status;
  await writeTodos(userId, todos);
  return todos;
}

/** 1-based index. Remove one item. */
export async function removeTodo(userId: string, index: number): Promise<Todo[]> {
  const { todos } = await readTodos(userId);
  const i = index - 1;
  if (i < 0 || i >= todos.length) {
    throw new Error(`没有第 ${index} 步（当前共 ${todos.length} 步，index 从 1 开始）`);
  }
  todos.splice(i, 1);
  await writeTodos(userId, todos);
  return todos;
}
