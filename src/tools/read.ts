import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { readTextFile } from '../workspace/files';

/**
 * Read a file from the user's workspace (host bind mount; the same dir `exec`
 * runs in). Returns line-numbered content so the model can cite positions.
 * Big files are paged via 1-based `offset` / `limit` (in lines). Binary files
 * are reported, not dumped.
 */
export const readTool = createTool({
  id: 'read',
  title: 'Read File',
  description:
    'Read a text file from the user\'s workspace by relative path (e.g. "src/app.py" or ' +
    '"uploads/data.csv"; the workspace root is /home/workspace). Returns the content with ' +
    'line numbers. Use it to inspect existing files before editing, or to read a file the ' +
    'user referenced. For large files pass offset (1-based start line) and limit (max lines, ' +
    'default 2000) to page through it. Binary files return a notice instead of bytes. Use ' +
    'glob to find a path and grep to locate content before reading.',
  inputSchema: z.object({
    path: z.string().min(1).describe('Workspace-relative file path, e.g. "src/app.py"'),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Start line, 1-based (default 1). For paging large files.'),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Max lines to return (default 2000). For paging large files.'),
  }),
  outputSchema: z.object({
    path: z.string(),
    size: z.number(),
    totalLines: z.number(),
    startLine: z.number(),
    content: z.string(),
    truncated: z.boolean(),
    notice: z.string().optional(),
  }),
  execute: async ({ path, offset, limit }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await readTextFile(userId, path, { offset, limit });
    return {
      path: r.path,
      size: r.size,
      totalLines: r.totalLines,
      startLine: r.startLine,
      content: r.content,
      truncated: r.truncated,
      notice: r.notice,
    };
  },
});
