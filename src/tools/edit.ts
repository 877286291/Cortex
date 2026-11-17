import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { userIdFromContext } from './context';
import { editTextFile } from '../workspace/files';

/**
 * Precise string-replacement edit of an existing file. `old_string` must match
 * exactly (incl. whitespace) and be unique in the file unless `replace_all` is
 * true — this prevents the model from silently corrupting a file by replacing
 * the wrong occurrence. Read the file first to get the exact text.
 */
export const editTool = createTool({
  id: 'edit',
  title: 'Edit File',
  description:
    'Edit an existing file in the user\'s workspace by replacing an exact string. Pass the ' +
    'current text (old_string) and the replacement (new_string). old_string must match the ' +
    'file byte-for-byte (including whitespace/indentation) and occur exactly once — otherwise ' +
    'the call fails; add surrounding context to disambiguate, or set replace_all=true to ' +
    'replace every occurrence. Prefer edit over rewrite for small changes. Read the file ' +
    'first (read tool) to copy the exact text. Use write to create a file or replace it wholly.',
  inputSchema: z.object({
    path: z.string().min(1).describe('Workspace-relative file path to edit'),
    old_string: z
      .string()
      .min(1)
      .describe('The exact current text to replace (must match byte-for-byte, incl. whitespace).'),
    new_string: z
      .string()
      .describe('The replacement text (may be empty to delete).'),
    replace_all: z
      .boolean()
      .optional()
      .describe('Replace every occurrence of old_string (default false).'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    path: z.string(),
    replacements: z.number(),
    message: z.string(),
  }),
  execute: async ({ path, old_string, new_string, replace_all }, { requestContext }) => {
    const userId = userIdFromContext(requestContext);
    if (!userId) throw new Error('no user identified for this request');
    const r = await editTextFile(userId, path, old_string, new_string, {
      replaceAll: replace_all,
    });
    return {
      ok: true,
      path: r.path,
      replacements: r.replacements,
      message: `已在 ${r.path} 替换 ${r.replacements} 处。`,
    };
  },
});
