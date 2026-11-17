import { mainModel } from '../llm';
import { plannerAgent } from './planner';
import { makeDelegationTools } from './delegate';
import { webSearchTool, fetchWebTool, dateTool, unitTool, userMemoryTool, calculatorTool, execTool } from '../tools';
import { coordinatorInstructions } from './prompts';
import { ContextCompressingAgent } from './context-compression';

/**
 * Coordinator — the "brain" / default entry point of the Cortex platform.
 *
 * It is the agent the user talks to, and it is now self-sufficient:
 *   - answers conversationally,
 *   - runs shell commands in the user's workspace (exec),
 *   - searches the live web (webSearch) and fetches page content (fetchWeb),
 *   - does date/time math (date), unit conversions (unit), and arithmetic
 *     (calculator),
 *   - delegates planning to the Planner (planTask).
 *
 * Heavy multi-tool research can still be delegated via planTask + the direct
 * tools, so the top level stays the single point the user interacts with.
 */
const { planTask } = makeDelegationTools({
  planner: plannerAgent,
});

export const coordinatorAgent = new ContextCompressingAgent({
  id: 'coordinator',
  name: 'Cortex Coordinator',
  instructions: coordinatorInstructions,
  model: mainModel(),
  tools: {
    planTask,
    webSearch: webSearchTool,
    fetchWeb: fetchWebTool,
    date: dateTool,
    unit: unitTool,
    userMemory: userMemoryTool,
    calculator: calculatorTool,
    exec: execTool,
  },
});
