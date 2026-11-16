import { Agent } from '@mastra/core/agent';
import { plannerModel } from '../llm';
import { plannerInstructions } from './prompts';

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
  instructions: plannerInstructions,
  model: plannerModel(),
});
