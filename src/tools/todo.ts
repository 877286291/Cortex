import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { CORTEX_USER_ID_KEY } from '../workspace/workspace';
import {
  readTodos,
  createTodos,
  addTodo,
  updateTodo,
  removeTodo,
  writeTodos,
  type Todo,
} from '../workspace/todo-store';

/**
 * Structured TODO list for complex tasks, backed by the user's TODO.md file
 * (workspace/todo-store.ts) — visible in the file browser, human-editable,
 * surviving container rebuilds. Same per-user resolution as userMemory/exec.
 *
 * The point: the agent turns "big goal" into a concrete step list, checks
 * items off as it goes, and can extend/repair the list mid-task.
 */

function userIdFrom(requestContext: unknown): string | undefined {
  const rc = requestContext as { get?: (k: string) => unknown } | undefined;
  const v = rc?.get?.(CORTEX_USER_ID_KEY);
  return typeof v === 'string' && v ? v : undefined;
}

const STATUS_DESC =
  'Step status. pending=待办, in_progress=进行中, done=已完成(勾选). Use done when a step is finished.';

export const todoTool = createTool({
  id: 'todo',
  title: 'Todo List',
  description:
    'Manage a structured TODO checklist for complex, multi-step tasks, saved in the user\'s ' +
    'workspace TODO.md (persists across conversations; the user can browse/edit it). ' +
    'USE IT WHEN A TASK HAS 3+ DISTINCT STEPS (a research report, a data pipeline, a multi-file ' +
    'code change, a multi-day plan) — create the list first, then mark each step in_progress while ' +
    'working and done when finished. For trivial single-step questions do NOT create a todo. ' +
    'Actions: create (replace list with new steps, at most 20, start with the first step in_progress), ' +
    'add (append one step), update (mark a step in_progress/done, optionally reword it), ' +
    'remove (drop a step), list (read current state). `index` is 1-based. After each action the ' +
    'updated list is returned so you can keep track. Keep steps short and concrete.',
  inputSchema: z.object({
    action: z.enum(['create', 'add', 'update', 'remove', 'list']),
    steps: z
      .array(z.string())
      .optional()
      .describe('For create: the full step list (1-20, concrete imperative phrases).'),
    step: z.string().optional().describe('For add: one new step to append.'),
    index: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('For update/remove: 1-based step index.'),
    status: z.enum(['pending', 'in_progress', 'done']).optional().describe(STATUS_DESC),
    text: z.string().optional().describe('For update: new wording of the step (optional).'),
  }),
  outputSchema: z.object({
    action: z.enum(['create', 'add', 'update', 'remove', 'list']),
    ok: z.boolean(),
    message: z.string(),
    todos: z.array(z.object({ text: z.string(), status: z.enum(['pending', 'in_progress', 'done']) })),
    remaining: z.number(),
  }),
  execute: async (input, ctx) => {
    const { action, steps, step, index, status, text } = input;
    const userId = userIdFrom(ctx.requestContext);
    if (!userId) throw new Error('no user identified for this request');

    let todos: Todo[];
    let message: string;
    switch (action) {
      case 'create':
        todos = await createTodos(userId, steps ?? []);
        // 首步直接置为进行中，减少一次 update 调用（并落盘）
        if (todos[0]) {
          todos[0].status = 'in_progress';
          await writeTodos(userId, todos);
        }
        message = `已创建 ${todos.length} 步 TODO（第 1 步进行中）。`;
        break;
      case 'add':
        todos = await addTodo(userId, step ?? '');
        message = `已追加 1 步，共 ${todos.length} 步。`;
        break;
      case 'update': {
        if (!index) throw new Error('update 需要 index（1 开始）');
        todos = await updateTodo(userId, index, { status, text });
        const t = todos[index - 1];
        message =
          t.status === 'done'
            ? `第 ${index} 步已完成 ✔，剩余 ${todos.filter((x) => x.status !== 'done').length} 步。`
            : `第 ${index} 步已更新为 ${t.status}。`;
        break;
      }
      case 'remove':
        if (!index) throw new Error('remove 需要 index（1 开始）');
        todos = await removeTodo(userId, index);
        message = `已删除 1 步，共 ${todos.length} 步。`;
        break;
      case 'list': {
        const r = await readTodos(userId);
        todos = r.todos;
        message = todos.length ? `当前共 ${todos.length} 步。` : '当前没有 TODO。';
        break;
      }
    }
    const remaining = todos.filter((t) => t.status !== 'done').length;
    return {
      action,
      ok: true,
      message,
      todos,
      remaining,
    };
  },
});
