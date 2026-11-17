import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { searchConversation } from '../workspace/conversation-store';

/**
 * Search the user's own past conversations ("搜历史对话/回忆") — e.g. "上次我问的
 * 那个 API 是什么", "我之前有没有提到过预算". Backed by the per-user JSONL
 * history that ContextCompressingAgent records each turn.
 */
export const conversationSearchTool = createTool({
  id: 'conversation_search',
  title: 'Search Past Conversations',
  description:
    'Search the user\'s OWN past conversation history for a keyword or phrase, to recall ' +
    'something discussed before ("我之前问的 X 是什么 / 上次提到过什么 / 有没有聊过 Y"). ' +
    'Returns matching past messages (user and assistant) with their timestamps, most ' +
    'relevant first. Use it when the user refers to earlier conversations. It only covers ' +
    'recent history that was recorded; if nothing is found, say so and ask for a reminder. ' +
    'Do NOT use it to look up general knowledge — use webSearch for that.',
  inputSchema: z.object({
    query: z
      .string()
      .min(1)
      .describe('The keyword/phrase to search for in past conversations.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('Max matching messages to return (default 20, max 50).'),
  }),
  outputSchema: z.object({
    query: z.string(),
    count: z.number(),
    truncated: z.boolean(),
    hits: z.array(
      z.object({
        threadId: z.string().optional(),
        time: z.number(),
        role: z.enum(['user', 'assistant']),
        text: z.string(),
      }),
    ),
    message: z.string(),
  }),
  execute: async ({ query, limit }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await searchConversation(userId, query, { limit });
    return {
      query: r.query,
      count: r.count,
      truncated: r.truncated,
      hits: r.hits,
      message: r.hits.length
        ? `在历史对话中找到 ${r.count} 条相关消息${r.truncated ? '（已达上限）' : ''}。`
        : '没有找到相关历史对话（可能还没记录过，或措辞不同）。',
    };
  },
});
