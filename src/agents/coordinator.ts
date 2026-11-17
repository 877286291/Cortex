import { mainModel } from '../llm';
import { plannerAgent } from './planner';
import { makeDelegationTools } from './delegate';
import {
  webSearchTool,
  fetchWebTool,
  dateTool,
  unitTool,
  userMemoryTool,
  calculatorTool,
  execTool,
  todoTool,
  subtasksTool,
  readTool,
  writeTool,
  editTool,
  globTool,
  grepTool,
  domainSearchTool,
  conversationSearchTool,
  showWidgetTool,
  presentFilesTool,
  askUserQuestionTool,
} from '../tools';
import { coordinatorInstructions } from './prompts';
import { ContextCompressingAgent } from './context-compression';

/**
 * Coordinator — the "brain" / default entry point of the Cortex platform.
 *
 * It is the agent the user talks to, and it is self-sufficient:
 *   - answers conversationally,
 *   - runs shell commands in the user's workspace (exec),
 *   - searches the live web (webSearch) and fetches page content (fetchWeb),
 *   - does date/time math (date), unit conversions (unit), and arithmetic
 *     (calculator),
 *   - keeps a structured TODO checklist for complex tasks (todo, in TODO.md),
 *   - spawns parallel sub-agents for independent sub-parts (subtasks),
 *   - delegates planning to the Planner (planTask),
 *   - edits the user's workspace files directly (read / write / edit / glob / grep),
 *   - runs systematic multi-source research (domain_search) and recalls past
 *     conversations (conversation_search),
 *   - renders in-chat visuals (show_widget), presents files/links (present_files),
 *     and asks structured multiple-choice questions (askUserQuestion).
 *
 * Difficulty routing (see prompts): trivial → answer directly; medium → direct
 * tools; complex → todo checklist first, subtasks for independent branches.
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
    todo: todoTool,
    subtasks: subtasksTool,
    read: readTool,
    write: writeTool,
    edit: editTool,
    glob: globTool,
    grep: grepTool,
    domain_search: domainSearchTool,
    conversation_search: conversationSearchTool,
    show_widget: showWidgetTool,
    present_files: presentFilesTool,
    askUserQuestion: askUserQuestionTool,
  },
});
