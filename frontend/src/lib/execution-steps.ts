import type {ToolCallState} from "./agui-chat";

export interface ExecutionStep {
  id: string;
  label: string;
  tool: string;
  detail?: string;
  hosts?: string[];
  reason?: string;
  state: "running" | "waiting" | "returned" | "failed" | "incomplete" | "rejected" | "timeout";
}

const names = new Map(Object.entries({
  read: "读取文件", write: "写入文件", edit: "编辑文件", exec: "执行命令",
  ls: "查看目录", glob: "查找文件", grep: "搜索内容", webSearch: "搜索网页",
  fetchWeb: "读取网页", browser: "浏览网页", present_files: "交付成果",
  show_widget: "生成交互组件", askUserQuestion: "确认需求", subtasks: "分派子任务",
  planTask: "制定计划", researchTask: "调研资料", todoWrite: "更新任务清单",
}));

export type ExecutionGroup = ExecutionStep[];

// Only combine adjacent web calls in the same state. Never bury approvals
// or individual failures inside another action.
export function executionGroups(steps: readonly ExecutionStep[]) {
  const groups: ExecutionGroup[] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (last && last[0].tool === step.tool && last[0].state === step.state &&
        (step.tool === "webSearch" || step.tool === "fetchWeb") &&
        (step.state === "returned" || step.state === "running")) {
      last.push(step);
    } else groups.push([step]);
  }
  return groups;
}

// Keep queries, credentials, paths, commands and page contents out of the trace.
function hostname(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return;
  try {
    return new URL(value).hostname.replace(/^www\./i, "");
  } catch { return; }
}

// Surface known failure categories only. Raw errors may include private URLs.
function webFailure(note: unknown) {
  if (typeof note !== "string") return "读取失败";
  const code = /^HTTP ([45]\d{2})$/i.exec(note.trim())?.[1];
  if (code) {
    if (code === "401" || code === "403") return "访问受限";
    if (code === "404" || code === "410") return "网页不存在";
    if (code === "408" || code === "504") return "访问超时";
    if (code === "429") return "请求过于频繁";
    return code.startsWith("5") ? "网站服务异常" : `请求失败（HTTP ${code}）`;
  }
  if (/timeout|timed out|超时/i.test(note)) return "访问超时";
  if (/no readable text/i.test(note)) return "未获取到可读内容";
  if (/certificate_verify_failed/i.test(note)) return "证书验证失败";
  if (/name or service not known|getaddrinfo|name resolution/i.test(note)) return "域名解析失败";
  if (/connection refused|connect attempts failed/i.test(note)) return "无法连接网站";
  if (note === "只支持 http/https 链接") return "不支持的链接";
  return "读取失败";
}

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
  if (tool.name === "fetchWeb") {
    const host = hostname((tool.input as {url?: unknown} | undefined)?.url);
    if (host) {
      step.hosts = [host];
      step.detail = host;
    }
  }
  if (tool.errorText || tool.state === "output-error") step.state = "failed";
  else if (tool.state === "output-available") {
    step.state = "returned";
    if (tool.name === "webSearch" && tool.output?.startsWith("[")) {
      try {
        const hits: unknown[] = JSON.parse(tool.output);
        const hosts = hits.map(hit => hostname((hit as {url?: unknown})?.url)).filter((host): host is string => !!host);
        step.hosts = [...new Set(hosts)];
        step.detail = hosts.length ? step.hosts.join("、") : "无网页来源";
      } catch { /* Partial or plain text results have no safe preview. */ }
    }
    if (tool.output?.startsWith("{")) {
      try {
        const result = JSON.parse(tool.output);
        if (tool.name === "fetchWeb" && !step.detail) {
          const host = hostname(result.finalUrl) || hostname(result.url);
          if (host) {
            step.hosts = [host];
            step.detail = host;
          }
        }
        if (result.rejected === true) step.state = "rejected";
        else if (result.timedOut === true) step.state = "timeout";
        else if (result.error || result.ok === false || result.success === false ||
            (typeof result.exitCode === "number" && result.exitCode !== 0)) step.state = "failed";
        if (step.state === "failed" && tool.name === "fetchWeb") {
          step.reason = webFailure(result.note ?? result.error);
        }
      } catch { /* A tool may return plain text. */ }
    }
  } else if (live && (tool.state === "requires-action" || tool.state === "requires-question")) {
    step.state = "waiting";
  }
  if (tool.name === "fetchWeb" && step.state === "failed") {
    step.reason ??= webFailure(tool.errorText);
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
