import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Render a rich visual in the chat: inline SVG, styled HTML, or a small chart.
 *
 * The model emits self-contained markup (inline SVG is the most reliable for
 * charts/diagrams — no external scripts). The frontend renders it in a sandboxed
 * iframe so it can't touch the page. This is the "可视化/交付" tool: use it when
 * the user benefits from a picture (a chart, a diagram, a formatted summary card)
 * rather than prose alone.
 *
 * The output carries both a `status` string (for the model to know it was shown)
 * and the `html`/`title` payload the frontend renders.
 */
const MAX_HTML = 40_000; // cap so a runaway widget can't bloat context

export const showWidgetTool = createTool({
  id: 'show_widget',
  title: 'Show Widget',
  description:
    'Render a visual widget inline in the chat for the user: a chart, diagram, table, ' +
    'or formatted summary card built as self-contained HTML/SVG. Prefer INLINE SVG for ' +
    'charts and diagrams (it renders reliably; do not rely on external JS libraries or ' +
    'network requests — the widget is sandboxed). Use it when a picture communicates better ' +
    'than text: data trends, comparisons, timelines, flow diagrams, or a polished result ' +
    'card. Keep it focused and labeled. After showing it, the user still gets your written ' +
    'answer around it.',
  inputSchema: z.object({
    title: z.string().min(1).describe('Short title shown above the widget.'),
    html: z
      .string()
      .min(1)
      .describe(
        'Self-contained markup to render (inline SVG, styled HTML, or a simple SVG chart). ' +
        'No external scripts/resources. Keep under ~40KB.',
      ),
    note: z.string().optional().describe('Optional one-line caption for the widget.'),
  }),
  outputSchema: z.object({
    kind: z.literal('widget'),
    status: z.string().describe('Confirmation for the model that the widget was rendered.'),
    title: z.string(),
    html: z.string(),
    note: z.string().optional(),
  }),
  execute: async ({ title, html, note }) => {
    const trimmed = html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
    return {
      kind: 'widget' as const,
      status: `已在对话中渲染可视化「${title}」。继续你的文字回答。`,
      title,
      html: trimmed,
      note,
    };
  },
});
