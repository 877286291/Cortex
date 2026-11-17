import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Present files / links to the user as tappable cards.
 *
 * Two kinds of items: workspace files (relative path — the frontend opens them in
 * the workspace panel / file tab) and external URLs (opened in a new tab). Use it
 * when you've produced deliverables (reports, code, data files) or are citing
 * sources the user should open, instead of just naming them in prose.
 *
 * The output carries a `status` string for the model + the items the frontend
 * renders as cards.
 */
export interface PresentItem {
  /** workspace-relative path, OR an http(s) url */
  target: string;
  /** display label */
  label: string;
  description?: string;
  kind: 'file' | 'link';
}

function classify(target: string): 'file' | 'link' {
  return /^https?:\/\//i.test(target.trim()) ? 'link' : 'file';
}

export const presentFilesTool = createTool({
  id: 'present_files',
  title: 'Present Files',
  description:
    'Show the user tappable cards for files or links they can open. Each item is either a ' +
    'workspace file (relative path you created/uploaded, e.g. "report.md", "src/app.py") or ' +
    'an external http(s) URL (a source or reference). Use it after you CREATE deliverables ' +
    '(write a report, generate a script, produce a data file) so the user can open them with ' +
    'one click, or to surface source links you want them to open. Prefer this over just ' +
    'listing paths in text. Give each item a clear label and short description.',
  inputSchema: z.object({
    items: z
      .array(
        z.object({
          target: z
            .string()
            .min(1)
            .describe(
              'A workspace-relative file path you created, OR an external http(s) URL.',
            ),
          label: z.string().min(1).describe('Short display name for the card.'),
          description: z
            .string()
            .optional()
            .describe('One-line description of what this is.'),
        }),
      )
      .min(1)
      .max(12)
      .describe('1-12 files/links to present as tappable cards.'),
  }),
  outputSchema: z.object({
    kind: z.literal('present_files'),
    status: z.string().describe('Confirmation for the model of how many cards were presented.'),
    items: z.array(
      z.object({
        target: z.string(),
        label: z.string(),
        description: z.string().optional(),
        kind: z.enum(['file', 'link']),
      }),
    ),
  }),
  execute: async ({ items }) => {
    const out: PresentItem[] = items.map((it) => ({
      target: it.target.trim(),
      label: it.label.trim(),
      description: it.description?.trim() || undefined,
      kind: classify(it.target),
    }));
    return {
      kind: 'present_files' as const,
      status: `已展示 ${out.length} 个文件/链接卡片给用户。`,
      items: out,
    };
  },
});
