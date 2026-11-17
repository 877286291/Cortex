import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { writeTextFile } from '../workspace/files';

/**
 * Create or overwrite a file in the user's workspace. Parent directories are
 * created automatically. 1MB content cap. This is the tool for producing
 * deliverables: code, reports, config, data files, etc.
 */
export const writeTool = createTool({
  id: 'write',
  title: 'Write File',
  description:
    'Create a new file or fully overwrite an existing file in the user\'s workspace ' +
    '(workspace-relative path, e.g. "report.md" or "src/utils.py"; parent dirs are created). ' +
    'Use it to produce deliverables: code, documents, reports, configs, data files. Provide the ' +
    'complete file content. To change part of an existing file prefer the edit tool instead of ' +
    'rewriting the whole file. Content is capped at 1MB per call.',
  inputSchema: z.object({
    path: z
      .string()
      .min(1)
      .describe('Workspace-relative file path to create/overwrite, e.g. "report.md"'),
    content: z
      .string()
      .describe('The full file content to write (overwrites existing content).'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    path: z.string(),
    bytes: z.number(),
    message: z.string(),
  }),
  execute: async ({ path, content }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await writeTextFile(userId, path, content);
    return {
      ok: true,
      path: r.path,
      bytes: r.bytes,
      message: `已写入 ${r.path}（${r.bytes} 字节）。`,
    };
  },
});
