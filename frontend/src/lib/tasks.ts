import type {IssueSource, TableSource} from "./connectors";

export const taskLabels = {
  queued: "排队中", pausing: "暂停中", paused: "已暂停", running: "执行中", waiting: "待确认", completed: "已完成",
  partial: "部分完成", needs_input: "待补充信息", unverified: "验收未通过",
  failed: "执行失败", interrupted: "已中断", cancelled: "已停止",
};

export type Acceptance = {
  status: "checked" | "incomplete" | "not_applicable";
  outcome: "completed" | "partial" | "needs_input" | "unverified";
  pending: string[];
};

export type Task = {
  threadId: string;
  runId: string;
  title: string;
  scheduleId?: string;
  trigger?: string;
  usage?: Usage;
  source?: IssueSource | TableSource;
  connectorId?: string;
  canRetry?: boolean;
  step: string;
  status: keyof typeof taskLabels;
  startedAt: number;
  endedAt: number | null;
  timeline: {at: number; label: string}[];
};

export async function loadTasks(signal: AbortSignal, unread = false): Promise<Task[]> {
  const response = await fetch(unread ? "/agent/tasks?unread=1" : "/agent/tasks", {cache: "no-store", signal});
  if (!response.ok) throw new Error("任务加载失败");
  return (await response.json()).tasks;
}

export async function markRead({threadId, runId}: Task) {
  const response = await fetch("/agent/tasks/read", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({threadId, runId}),
    keepalive: true,
  });
  if (!response.ok) throw new Error("无法更新已读状态");
}

export type TaskAction = "pause" | "resume" | "stop";

export async function taskControl<A extends TaskAction | "retry">(
  {threadId, runId}: Pick<Task, "threadId" | "runId">, action: A, signal?: AbortSignal,
): Promise<A extends "retry" ? {prompt: string} : Task> {
  const res = await fetch("/agent/tasks/control", {
    method: "POST", signal, headers: {"Content-Type": "application/json"},
    body: JSON.stringify({threadId, runId, action}),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.message || "任务操作失败");
  return result;
}

export type Budget = {
  maxTokens?: number;
  timeoutSeconds?: number;
  maxCost?: number;
  inputPerMillion?: number;
  outputPerMillion?: number;
};

export type TaskOptions = {budget?: Budget; learning?: boolean};
export type Usage = {
  inputTokens: number; outputTokens: number; totalTokens: number;
  calls: number; elapsedMs: number; cost: number | null; estimated: boolean; stoppedBy: string | null;
};
