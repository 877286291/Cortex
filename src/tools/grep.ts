import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { grepFiles } from '../workspace/files';

/**
 * Search file *contents* by regex across the user's workspace. Returns
 * file:line:text matches. The container has no ripgrep, so this scans the host
 * bind mount directly (bounded: 200 matches, skips binary + oversized files).
 */
export const grepTool = createTool({
  id: 'grep',
  title: 'Search File Contents',
  description:
    'Search the contents of files in the user\'s workspace for a regular expression ' +
    'and return matching lines as file:line:text. `pattern` is a JS-style regex (use ' +
    'caseSensitive=false for case-insensitive). Optionally filter which files are scanned ' +
    'with `include` (a glob like "*.py" or "**/src/**"). Use it to locate code or text ' +
    'without reading whole files — find the file with glob, the line with grep, then read ' +
    'the exact range. Skips binary and oversized files; results are capped at 200 matches.',
  inputSchema: z.object({
    pattern: z
      .string()
      .min(1)
      .describe('Regular expression to match in file contents, e.g. "TODO|FIXME" or "def\\s+\\w+"'),
    include: z
      .string()
      .optional()
      .describe('Optional glob to restrict which files are scanned, e.g. "*.py" or "**/src/**"'),
    case_sensitive: z
      .boolean()
      .optional()
      .describe('Whether the match is case-sensitive (default true).'),
    max_matches: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max matches to return (default 200, max 200).'),
  }),
  outputSchema: z.object({
    pattern: z.string(),
    count: z.number(),
    truncated: z.boolean(),
    matches: z.array(
      z.object({
        file: z.string(),
        line: z.number(),
        text: z.string(),
      }),
    ),
    message: z.string(),
  }),
  execute: async ({ pattern, include, case_sensitive, max_matches }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await grepFiles(userId, pattern, {
      include,
      caseSensitive: case_sensitive,
      maxMatches: max_matches,
    });
    return {
      pattern: r.pattern,
      count: r.count,
      truncated: r.truncated,
      matches: r.matches,
      message: r.matches.length
        ? `命中 ${r.count} 处${r.truncated ? '（已达上限，结果可能不完整）' : ''}。`
        : `没有内容匹配 ${pattern}。`,
    };
  },
});
