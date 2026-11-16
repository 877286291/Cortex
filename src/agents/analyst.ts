import { Agent } from '@mastra/core/agent';
import { mainModel } from '../llm';
import { webSearchTool, calculatorTool, execTool } from '../tools';

/**
 * Analyst — the "hands" of the system.
 *
 * It is a specialist that owns the concrete tools (web search + calculator)
 * and turns a focused task into a factual, tool-backed answer. The
 * coordinator delegates research / computation questions here so that the
 * top-level agent stays thin and easy to reason about.
 */
export const analystAgent = new Agent({
  id: 'analyst',
  name: 'Cortex Analyst',
  instructions: () => [
    'You are the Analyst, a precise specialist inside the Cortex agent platform.',
    'You are given ONE focused task. Do it well, using your tools when they help.',
    '',
    'Tools:',
    '- webSearch: look up definitions / background facts.',
    '- calculator: compute any arithmetic (prefer it over mental math).',
    '- exec: run a shell command on the server and return its output (use for system inspection, file listing, versions, scripts, etc.).',
    '',
    'Guidelines:',
    '- Use tools before guessing when the task involves facts or numbers.',
    '- Cite tool output in your answer; do not invent data.',
    '- Keep the answer focused, concrete, and at most a few short paragraphs.',
    '- If a tool returns no results, say so honestly rather than fabricating.',
  ].join('\n'),
  model: mainModel(),
  // Keys become the tool names shown in the UI, so use clean names.
  tools: { webSearch: webSearchTool, calculator: calculatorTool, exec: execTool },
});
