import type {ToolCallState} from "./agui-chat";

export interface ExecutionStep {
  id: string;
  label: string;
  tool: string;
  detail?: string;
  state: "running" | "waiting" | "returned" | "failed" | "incomplete" | "rejected" | "timeout";
}

const names = new Map(Object.entries({
  read: "读取文件", write: "写入文件", edit: "编辑文件", exec: "执行命令",
  ls: "查看目录", glob: "查找文件", grep: "搜索内容", webSearch: "搜索网页",
  fetchWeb: "读取网页", browser: "浏览网页", present_files: "交付成果",
  show_widget: "生成交互组件", askUserQuestion: "确认需求", subtasks: "分派子任务",
  planTask: "制定计划", researchTask: "调研资料", todoWrite: "更新任务清单",
}));

// Only display a short filename. Tool arguments and results may contain
// commands, credentials or entire documents and must stay out of the UI.
function describe(tool: ToolCallState, live: boolean): ExecutionStep {
  const step: ExecutionStep = {
    id: tool.id,
    tool: tool.name,
    label: names.get(tool.name) ?? tool.name,
    state: live ? "running" : "incomplete",
  };
  if (["read", "write", "edit"].includes(tool.name)) {
    const input = tool.input as {path?: unknown; file_path?: unknown} | undefined;
    const path = input?.path ?? input?.file_path;
    if (typeof path === "string") step.detail = path.split(/[\\/]/).pop();
  }
  if (tool.errorText || tool.state === "output-error") step.state = "failed";
  else if (tool.state === "output-available") {
    step.state = "returned";
    if (tool.output?.startsWith("{")) {
      try {
        const result = JSON.parse(tool.output);
        if (result.rejected === true) step.state = "rejected";
        else if (result.timedOut === true) step.state = "timeout";
        else if (result.error || result.ok === false || result.success === false ||
            (typeof result.exitCode === "number" && result.exitCode !== 0)) step.state = "failed";
      } catch { /* A tool may return plain text. */ }
    }
  } else if (live && (tool.state === "requires-action" || tool.state === "requires-question")) {
    step.state = "waiting";
  }
  return step;
}

// The reducer replaces the tools array on every tool event. Preserve step
// identity across unrelated streaming tokens and later turns.
const cache = new WeakMap<readonly ToolCallState[], {live: boolean; steps: ExecutionStep[]}>();
export function executionSteps(tools: readonly ToolCallState[], live: boolean) {
  if (!tools.length) return undefined;
  const cached = cache.get(tools);
  if (cached?.live === live) return cached.steps;
  const steps = tools.map((tool) => describe(tool, live));
  cache.set(tools, {live, steps});
  return steps;
}
