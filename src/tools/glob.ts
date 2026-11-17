import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { globFiles } from '../workspace/files';

/**
 * Find files by name pattern across the user's workspace. Returns matching
 * relative paths. The container has no ripgrep/fd, so this walks the host bind
 * mount directly (bounded: 200 results, skips node_modules/.git/...).
 */
export const globTool = createTool({
  id: 'glob',
  title: 'Find Files by Pattern',
  description:
    'Find files in the user\'s workspace by name/glob pattern. `pattern` may be a ' +
    'relative glob, e.g. "src/**/*.py", "*.md", or "**/config.*" ("**" spans directories). ' +
    'Returns matching workspace-relative paths (up to 200). Use it to discover what files ' +
    'exist before reading or grepping — it is much cheaper than listing everything with ' +
    'exec. Directories like node_modules/.git are skipped.',
  inputSchema: z.object({
    pattern: z
      .string()
      .min(1)
      .describe('Glob pattern to match file paths, e.g. "src/**/*.py" or "*.md"'),
  }),
  outputSchema: z.object({
    pattern: z.string(),
    count: z.number(),
    truncated: z.boolean(),
    files: z.array(z.string()),
    message: z.string(),
  }),
  execute: async ({ pattern }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await globFiles(userId, pattern);
    return {
      pattern: r.pattern,
      count: r.count,
      truncated: r.truncated,
      files: r.files,
      message: r.files.length
        ? `匹配 ${r.count} 个文件${r.truncated ? '（已达上限，结果可能不完整）' : ''}。`
        : `没有匹配 ${pattern} 的文件。`,
    };
  },
});
