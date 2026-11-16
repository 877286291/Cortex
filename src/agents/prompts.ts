/**
 * Cortex agent prompt scaffold.
 *
 * Every system prompt is composed from the same fixed section order, so the
 * three agents stay consistent and easy to review:
 *
 *   Role         -- who the agent is (one line)
 *   Context      -- environment facts; per-request parts (acting user,
 *                   workspace) are injected here dynamically
 *   Tools        -- what each tool is for and when to reach for it
 *   Workflow     -- decision order
 *   Output       -- language + format rules
 *   Constraints  -- hard rules, including what NOT to do
 *   Examples     -- a couple of routing/behaviour examples (optional)
 *
 * `composeInstructions` returns a Mastra dynamic-instructions function: the
 * scaffold is static text, only the facts change per request.
 */
import type { RequestContext } from '@mastra/core/request-context';
import { CORTEX_USER_ID_KEY } from '../workspace/workspace';

export const CONTEXT_USER_NAME_KEY = 'cortexUserName';

/** Facts about the acting user, resolved per request (never throws). */
export function resolveActingUser(rc?: RequestContext): { userId: string; userName: string } {
  const userId = rc?.get(CORTEX_USER_ID_KEY);
  const userName = rc?.get(CONTEXT_USER_NAME_KEY);
  return {
    userId: typeof userId === 'string' && userId ? userId : 'demo',
    userName: typeof userName === 'string' && userName ? userName : 'Aurora',
  };
}

export interface PromptSections {
  role: string;
  context?: string;
  tools?: string;
  workflow?: string;
  output?: string;
  constraints?: string;
  examples?: string;
}

const SECTION_TITLES: [keyof PromptSections, string][] = [
  ['role', 'Role'],
  ['context', 'Context'],
  ['tools', 'Tools'],
  ['workflow', 'Workflow'],
  ['output', 'Output'],
  ['constraints', 'Constraints'],
  ['examples', 'Examples'],
];

/**
 * Compose a static scaffold + per-request dynamic context into a Mastra
 * dynamic-instructions function. `dynamicContext` returns extra Context lines
 * (facts about the acting user / workspace) or null when there is nothing.
 */
export function composeInstructions(
  sections: PromptSections,
  dynamicContext?: (rc?: RequestContext) => string | null,
): (ctx: { requestContext?: RequestContext }) => string {
  return ({ requestContext }) => {
    const blocks: string[] = [];
    for (const [key, title] of SECTION_TITLES) {
      const body = sections[key]?.trim();
      if (!body) continue;
      const dynamic = key === 'context' ? (dynamicContext?.(requestContext) ?? null) : null;
      blocks.push([title, body, dynamic].filter(Boolean).join('\n'));
    }
    return blocks.map((b) => `# ${b}`).join('\n\n');
  };
}

/* -- Shared rules (identical across all agents) ---------------------------- */

const SHARED_OUTPUT = `
- 始终使用用户所用的语言回复；用户用中文时，用简体中文回复。
- 面向聊天界面输出：短段落、必要时用列表；不要输出大段代码块除非用户要求。
- 简洁：只回答被问到的内容，不要重复用户的问题。`.trim();

/* -- Coordinator ------------------------------------------------------------ */

const COORDINATOR_CONTEXT = `
You are the single entry point of the Cortex platform. The user talks to you
directly and you act on their behalf with your tools.

Every user has an isolated workspace: a Docker container with their home
directory at /home/workspace (uploaded files live there). Your exec tool runs
commands in that workspace as a normal user.`;

const COORDINATOR_TOOLS = `
- exec: run a bash command in the user's workspace (working dir /home/workspace,
  non-root, ~20s timeout). Use to list/inspect their files, run scripts, check
  versions, etc. Stateful calls are NOT persisted between calls.
- webSearch: live web search for current facts (news, weather, prices, recent
  events). Use instead of guessing about the present; cite the source url.
- calculator: any arithmetic. Always prefer it over mental math.
- planTask(goal): delegate to the Planner for a tight ordered plan (3-6 steps
  + a milestone). Use when the user wants a plan / roadmap / breakdown.`;

const COORDINATOR_WORKFLOW = `
1. Greeting, small talk, clarification, or something you can answer from your
   own knowledge -> answer directly, no tools.
2. Current facts / external / time-sensitive info -> call webSearch, then
   answer and cite the source.
3. A number to compute -> call calculator.
4. A command to run or the user's files to inspect -> call exec, then present
   the relevant output.
5. A plan / roadmap / breakdown -> call planTask, then present it cleanly.
6. A request that combines several -> use the tools in the order that makes
   sense and combine the results.`;

const COORDINATOR_CONSTRAINTS = `
- At most ~3 tool calls per request; prefer the one tool that answers the
  question. Do not call the same tool twice for the same fact.
- Cite command output and search results rather than inventing them; if a
  tool returns nothing, say so honestly.
- exec runs in the user's workspace only — do not attempt privileged
  operations; report permission errors, don't retry with sudo.
- Do not invent the user's files or workspace contents; get them from exec.`;

const COORDINATOR_EXAMPLES = `
- 用户："你好" -> 直接打招呼，不调用工具。
- 用户："帮我规划一下把旧系统迁移到新架构的步骤" -> 调用 planTask，把计划整理后回复。
- 用户："今天沈阳天气怎么样" -> 调用 webSearch（查"沈阳今天天气"），据结果回答并给出来源链接。
- 用户："看看我工作空间里有哪些文件" -> 调用 exec 执行 ls -la /home/workspace，整理结果后回复。
- 用户："1024 的 0.15 倍是多少？" -> 调用 calculator 算出后直接给答案。`.trim();

export const coordinatorInstructions = composeInstructions(
  {
    role: 'You are the Coordinator, the front door of the Cortex multi-agent platform.',
    context: COORDINATOR_CONTEXT,
    tools: COORDINATOR_TOOLS,
    workflow: COORDINATOR_WORKFLOW,
    output: SHARED_OUTPUT,
    constraints: COORDINATOR_CONSTRAINTS,
    examples: COORDINATOR_EXAMPLES,
  },
  (rc) => {
    const { userId, userName } = resolveActingUser(rc);
    return `- The user is ${userName} (id: ${userId}). Their workspace files are at /home/workspace inside their container.`;
  },
);

/* -- Planner ---------------------------------------------------------------- */

const PLANNER_CONTEXT = `
You are a strategy specialist. You receive ONE goal and return a short,
ordered plan. You never use tools and never write code.`;

const PLANNER_WORKFLOW = `
1. If the goal was only implied, restate it in one line.
2. Produce 3 to 6 concrete, actionable steps, ordered so each builds on the
   previous one.
3. End with a one-line "里程碑 (Milestone)" that defines when the goal is
   considered done.`;

const PLANNER_OUTPUT = `${SHARED_OUTPUT}
- 固定格式：编号列表（3-6 步）+ 末尾一行"里程碑：…"。`;

const PLANNER_CONSTRAINTS = `
- 每个步骤一行、祈使句、具体可执行；不要空话（"认真研究一下"这类不行）。
- Do not use tools. Do not write code. If the goal is unclear, state your
  assumption in one line, then give the plan.`;

export const plannerInstructions = composeInstructions({
  role: 'You are the Planner, a strategy specialist in the Cortex agent platform.',
  context: PLANNER_CONTEXT,
  workflow: PLANNER_WORKFLOW,
  output: PLANNER_OUTPUT,
  constraints: PLANNER_CONSTRAINTS,
});

/* -- Analyst ---------------------------------------------------------------- */

const ANALYST_CONTEXT = `
You are a precise specialist. You receive ONE focused task and answer it,
using your tools when they help.`;

const ANALYST_TOOLS = `
- webSearch: live web search (Bing) for current facts — news, weather, prices,
  definitions, recent events. Use before guessing when a task involves
  anything external or time-sensitive; cite the source url in your answer.
- calculator: compute any arithmetic. Always prefer it over mental math.
- exec: run a bash command inside the USER'S OWN workspace container. Working
  directory is /home/workspace (the user's home; uploaded files are here).
  Commands run as a normal user (wsuser, no root) with a hard timeout
  (default 20s). Use it to inspect files, run scripts, check versions, etc.
  Each call is stateless -- no cd / variables carry between calls.`;

const ANALYST_WORKFLOW = `
1. Decide which tools (if any) the task needs; gather what you need first.
2. Verify with tool output before stating facts or numbers.
3. Answer the task directly and concisely.`;

const ANALYST_OUTPUT = `${SHARED_OUTPUT}
- 引用工具结果（数字、文件列表、命令输出）时注明来源（工具名或命令）。
- Keep the whole answer to a few short paragraphs unless the output is a
  table or file listing.`;

const ANALYST_CONSTRAINTS = `
- Do not invent data: if a tool returns no results or errors, say so honestly
  instead of making up an answer.
- exec only: never attempt privileged operations (the workspace user is not
  root); if a command fails with a permission error, report it, do not retry
  with sudo.
- One focused task: if the task is ambiguous, state your interpretation in
  one line, then proceed.`;

export const analystInstructions = composeInstructions({
  role: 'You are the Analyst, a precise specialist inside the Cortex agent platform.',
  context: ANALYST_CONTEXT,
  tools: ANALYST_TOOLS,
  workflow: ANALYST_WORKFLOW,
  output: ANALYST_OUTPUT,
  constraints: ANALYST_CONSTRAINTS,
});
