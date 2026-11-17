import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { mainModel } from '../llm';
import { webSearchTool } from './web-search';
import { fetchWebTool } from './web-fetch';
import { dateTool } from './date-tool';
import { unitTool } from './unit-tool';
import { calculatorTool } from './calculator';
import { execTool } from './exec';

/**
 * Dynamic sub-agent spawning.
 *
 * When the coordinator judges a task complex (several INDEPENDENT sub-parts),
 * it calls `subtasks` with 2-5 focused sub-tasks. This tool spawns fresh
 * worker agents ON THE FLIGHT (one per sub-task) and runs them in PARALLEL,
 * returning each worker's answer back to the coordinator, which then
 * integrates the results.
 *
 * Workers are leaf agents: they get the concrete tools (web / fetch / date /
 * unit / calculator / exec) but deliberately NOT `subtasks` or `todo`, so a
 * worker can never spawn another worker (no recursion, no runaway fan-out).
 */

const WORKER_INSTRUCTIONS = `You are a focused worker sub-agent of the Cortex platform.
You receive exactly ONE self-contained sub-task. Use your tools to do it
well and return a concise, self-contained answer:
- Verify facts with tools before stating them (webSearch/fetchWeb for external
  facts, date for "today", calculator for math, exec for the user's workspace).
- Answer in the same language as the sub-task.
- Be concise: lead with the answer, then at most a few supporting details.
- Do NOT ask the user anything — you have no user channel; state assumptions
  in one line if needed. Do NOT plan beyond your sub-task.`;

const MAX_SUBTASKS = 5;

export const subtasksTool = createTool({
  id: 'subtasks',
  title: 'Parallel Subtasks',
  description:
    'Spawn focused sub-agents that work in PARALLEL on independent sub-tasks and return their ' +
    'answers at once. Use ONLY when the current task decomposes into 2-5 INDEPENDENT parts that ' +
    'do not depend on each other (e.g. "compare 3 products" → one sub-task per product; ' +
    '"check these 4 services" → one per service; "research A and B" → one each). Each sub-task ' +
    'must be self-contained: state the full context it needs, since workers cannot see the ' +
    'conversation. Do NOT use it for sequential steps (step 2 needs step 1\'s output) — do those ' +
    'yourself, ideally tracked with the todo tool. Do NOT use it for trivial single questions. ' +
    'After results come back, integrate them into one coherent answer for the user.',
  inputSchema: z.object({
    tasks: z
      .array(
        z.object({
          task: z
            .string()
            .min(1)
            .describe(
              'One self-contained sub-task (full context included — workers cannot see the conversation)',
            ),
        }),
      )
      .min(2)
      .max(MAX_SUBTASKS)
      .describe(`2-${MAX_SUBTASKS} independent sub-tasks to run in parallel`),
  }),
  outputSchema: z.object({
    results: z.array(
      z.object({
        index: z.number(),
        task: z.string(),
        ok: z.boolean(),
        answer: z.string(),
      }),
    ),
  }),
  execute: async ({ tasks }, { requestContext }) => {
    // Fresh worker per sub-task; all spawn together, run concurrently.
    const workers = tasks.map(
      (_, i) =>
        new Agent({
          id: `cortex-worker-${i + 1}`,
          name: `Cortex Worker ${i + 1}`,
          instructions: WORKER_INSTRUCTIONS,
          model: mainModel(),
          tools: {
            webSearch: webSearchTool,
            fetchWeb: fetchWebTool,
            date: dateTool,
            unit: unitTool,
            calculator: calculatorTool,
            exec: execTool,
          },
        }),
    );

    const results = await Promise.all(
      tasks.map(async (t, i) => {
        try {
          const r = await workers[i].generate([{ role: 'user', content: t.task }], {
            ...(requestContext ? { requestContext } : {}),
          });
          return {
            index: i + 1,
            task: t.task,
            ok: true,
            answer: r.text ?? '',
          };
        } catch (e) {
          return {
            index: i + 1,
            task: t.task,
            ok: false,
            answer: `子任务执行失败：${e instanceof Error ? e.message : String(e)}`,
          };
        }
      }),
    );
    return { results };
  },
});
