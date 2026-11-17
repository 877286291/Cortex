import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { CORTEX_USER_ID_KEY } from '../workspace/workspace';
import { readProfile, saveFact, deleteFact } from '../workspace/user-profile';

/**
 * Long-term user memory, backed by the user's USER.md file (see
 * workspace/user-profile.ts). The profile lives at <workspace root>/USER.md —
 * visible to the user, human-editable, and surviving container rebuilds.
 *
 * The current user is resolved from the request context (set by the CopilotKit
 * route's setContext hook), exactly like the exec tool — never from input.
 */

function userIdFrom(requestContext: unknown): string | undefined {
  const rc = requestContext as { get?: (k: string) => unknown } | undefined;
  const v = rc?.get?.(CORTEX_USER_ID_KEY);
  return typeof v === 'string' && v ? v : undefined;
}

const KEY_HINT = `建议的 key：位置, 城市, 国家, 语言, 时区, 称呼, 职业, 偏好, 兴趣, 风格`;

export const userMemoryTool = createTool({
  id: 'userMemory',
  title: 'User Memory',
  description:
    'Manage the user\'s long-term profile, saved in their workspace USER.md file ' +
    '(persists across conversations; the user can also read/edit it). ' +
    'Use action=save when the user states a durable personal fact about themselves ' +
    '(location, language, name/称呼, timezone, preferences); action=list to review ' +
    'what you already know; action=delete to drop a fact (e.g. they moved or ' +
    'corrected you). `replace` defaults to true; pass replace=false to keep an ' +
    'existing value. Do NOT save ephemeral or task-specific info — only stable ' +
    `personal attributes. ${KEY_HINT}. After saving or deleting, briefly confirm.`,
  inputSchema: z.object({
    action: z.enum(['save', 'list', 'delete']).describe('Operation to perform'),
    key: z
      .string()
      .optional()
      .describe(`Fact key for save/delete (e.g. 位置, 语言, 称呼). ${KEY_HINT}`),
    value: z
      .string()
      .optional()
      .describe('Fact value for save (e.g. 北京, 中文, 简洁).'),
    replace: z
      .boolean()
      .optional()
      .describe('When saving over an existing key, overwrite it (default true). false keeps the old value.'),
  }),
  outputSchema: z.object({
    action: z.enum(['save', 'list', 'delete']),
    ok: z.boolean(),
    message: z.string(),
    path: z.string(),
    facts: z.array(z.object({ key: z.string(), value: z.string() })).default([]),
  }),
  execute: async ({ action, key, value, replace = true }, { requestContext }) => {
    const userId = userIdFrom(requestContext);
    if (!userId) throw new Error('no user identified for this request');

    if (action === 'list') {
      const p = await readProfile(userId);
      return {
        action,
        ok: true,
        path: p.path,
        message: p.facts.length ? `当前记住 ${p.facts.length} 项：` : '当前 USER.md 里还没有记住任何信息。',
        facts: p.facts,
      };
    }

    if (!key?.trim()) throw new Error('save/delete 需要 key');

    if (action === 'save') {
      const r = await saveFact(userId, key, value ?? '', { replace });
      const p = await readProfile(userId);
      return {
        action,
        ok: true,
        path: p.path,
        message: r.changed ? `已记住：${r.key}=${r.value}（写入 USER.md）。` : `${r.key} 已存在且值相同，未改动。`,
        facts: p.facts,
      };
    }

    // delete
    const r = await deleteFact(userId, key);
    const p = await readProfile(userId);
    return {
      action,
      ok: r.changed,
      path: p.path,
      message: r.changed ? `已从 USER.md 删除：${key}。` : `USER.md 里没有 ${key}，无需删除。`,
      facts: p.facts,
    };
  },
});
