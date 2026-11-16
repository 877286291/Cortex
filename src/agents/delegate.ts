import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { Agent } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';

/**
 * Delegation helpers.
 *
 * A "tool" that forwards a task to another Mastra agent and returns its
 * text answer. This is how the coordinator routes work to the planner and
 * the analyst — a simple, explicit, inspectable delegation pattern that
 * works over the same AG-UI stream as everything else.
 *
 * The caller's `requestContext` (carrying the authenticated user id) is
 * forwarded to the sub-agent so its tools can act on the right per-user
 * workspace.
 */
function makeDelegationTool(
  id: string,
  title: string,
  description: string,
  agent: Agent,
) {
  return createTool({
    id,
    title,
    description,
    inputSchema: z.object({
      task: z
        .string()
        .min(1)
        .describe('The specific, self-contained task to hand to this specialist'),
    }),
    outputSchema: z.object({
      answer: z.string(),
    }),
    execute: async ({ task }, { requestContext }: { requestContext?: RequestContext }) => {
      const result = await agent.generate([{ role: 'user', content: task }], {
        ...(requestContext ? { requestContext } : {}),
      });
      return { answer: result.text ?? '' };
    },
  });
}

/** Factory — takes the specialist agents and returns the delegation tools.
 * `analyst` is optional: when omitted, only the planning tool is returned. */
export function makeDelegationTools(agents: {
  planner: Agent;
  analyst?: Agent;
}) {
  const planTask = makeDelegationTool(
    'planTask',
    'Delegate to Planner',
    'Hand a goal to the Planner specialist. It returns a tight, ordered plan of concrete steps. Use when the user asks for a plan, roadmap, or breakdown of how to do something.',
    agents.planner,
  );

  if (!agents.analyst) return { planTask };

  const researchTask = makeDelegationTool(
    'researchTask',
    'Delegate to Analyst',
    'Hand a focused question, computation, or shell command to the Analyst specialist. It uses web-search, calculator, and exec (run commands) tools to return a factual answer or command output. Use for lookups, definitions, math, or running/inspecting commands.',
    agents.analyst,
  );

  return { planTask, researchTask };
}
