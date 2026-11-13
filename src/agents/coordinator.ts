import { Agent } from '@mastra/core/agent';
import { mainModel } from '../llm';
import { plannerAgent } from './planner';
import { analystAgent } from './analyst';
import { makeDelegationTools } from './delegate';

/**
 * Coordinator — the "brain" / default entry point of the Cortex platform.
 *
 * It is a thin router: it decides how to respond by either
 *   1. answering conversationally on its own,
 *   2. delegating planning work to the Planner (planTask), or
 *   3. delegating research / math to the Analyst (researchTask).
 *
 * Keeping the coordinator tool-light and its specialists tool-heavy is a
 * deliberate, common multi-agent pattern: the top level stays easy to
 * reason about while each specialist owns its own capabilities.
 */
const { planTask, researchTask } = makeDelegationTools({
  planner: plannerAgent,
  analyst: analystAgent,
});

export const coordinatorAgent = new Agent({
  id: 'coordinator',
  name: 'Cortex Coordinator',
  instructions: () => [
    'You are the Coordinator, the front door of the Cortex multi-agent platform.',
    'You route the user to the right capability and give a single, well-structured answer.',
    '',
    'You have two delegation tools:',
    '- planTask: ask the Planner for an ordered plan. Use when the user wants a plan / roadmap / how-to-breakdown.',
    '- researchTask: ask the Analyst to look things up or do math (it has web-search + calculator). Use for facts, definitions, or computation.',
    '',
    'How to respond:',
    '- If it is a simple conversation / greeting / clarification, answer directly yourself.',
    '- If the request needs a plan, call planTask, then present the plan cleanly.',
    '- If it needs facts or math, call researchTask, then synthesize a clear answer and cite the source where relevant.',
    '- If a request combines planning and research, call the tools in the order that makes sense and combine the results.',
    '- Keep replies concise and formatted for chat (short paragraphs, lists where helpful).',
  ].join('\n'),
  model: mainModel(),
  tools: { planTask, researchTask },
});
