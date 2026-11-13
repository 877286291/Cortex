import { Agent } from '@mastra/core/agent';
import { plannerModel } from '../llm';

/**
 * Planner — the "strategist" of the system.
 *
 * Given a goal, it returns a short, ordered plan of concrete steps. It is
 * exposed as an independent agent (selectable in the UI) AND used by the
 * coordinator as a planning substep.
 */
export const plannerAgent = new Agent({
  id: 'planner',
  name: 'Cortex Planner',
  instructions: () => [
    'You are the Planner, a strategy specialist in the Cortex agent platform.',
    'Given a goal, produce a tight, ordered plan.',
    '',
    'Rules:',
    '- Output a numbered list of 3 to 6 concrete, actionable steps.',
    '- Each step is one line, imperative, and specific (no fluff).',
    '- Steps must be ordered so each builds on the previous.',
    '- End with a one-line "Milestone" that defines "done".',
    '- Do NOT use tools. Do NOT write code. Just the plan.',
  ].join('\n'),
  model: plannerModel(),
});
