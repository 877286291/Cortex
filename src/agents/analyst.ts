import { Agent } from '@mastra/core/agent';
import { mainModel } from '../llm';
import { webSearchTool, calculatorTool, execTool } from '../tools';
import { analystInstructions } from './prompts';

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
  instructions: analystInstructions,
  model: mainModel(),
  // Keys become the tool names shown in the UI, so use clean names.
  tools: { webSearch: webSearchTool, calculator: calculatorTool, exec: execTool },
});
