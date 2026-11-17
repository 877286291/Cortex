import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Ask the user a structured multiple-choice question with tappable options.
 *
 * Use it when you are blocked on a decision that is genuinely the user's to
 * make (which option to take, whether to proceed) and the choices are discrete.
 * The frontend renders the options as clickable buttons; the user's pick comes
 * back as their next message, which you then act on.
 *
 * The output carries a `status` string for the model + the question/options
 * payload the frontend renders.
 */
export const askUserQuestionTool = createTool({
  id: 'askUserQuestion',
  title: 'Ask the User',
  description:
    'Ask the user a structured multiple-choice question with tappable options. Use it ' +
    'ONLY when you are genuinely blocked on a decision that belongs to the user and the ' +
    'answers are a small discrete set (which approach to take, which file to modify, ' +
    'proceed or not, which of N items). Provide the question and 2+ clear options ' +
    '(set allow_multiple=true if more than one can be chosen). Do NOT use it for ' +
    'clarifications you can resolve yourself or for open-ended questions — just ask in ' +
    'text. After it returns, wait for the user\'s selection before acting on it.',
  inputSchema: z.object({
    question: z
      .string()
      .min(1)
      .describe('The question to ask, written so it makes sense on its own.'),
    options: z
      .array(z.string().min(1))
      .min(2)
      .max(6)
      .describe('2-6 discrete answer options (each a short label).'),
    allow_multiple: z
      .boolean()
      .optional()
      .describe('Allow the user to pick more than one option (default false).'),
  }),
  outputSchema: z.object({
    kind: z.literal('ask'),
    status: z.string().describe('Confirmation for the model that the question was presented.'),
    question: z.string(),
    options: z.array(z.string()),
    allow_multiple: z.boolean(),
  }),
  execute: async ({ question, options, allow_multiple = false }) => {
    return {
      kind: 'ask' as const,
      status: `已向用户展示选择题「${question}」，含 ${options.length} 个选项。等待用户选择后再继续。`,
      question,
      options,
      allow_multiple,
    };
  },
});
