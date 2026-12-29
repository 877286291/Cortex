"use client";

import {
  ArrowDownToLine, ArrowUpRight, ChevronRight, CircleCheck, CircleExclamation,
  CirclePause, CircleQuestion, CircleStop, CircleXmark, Clock, ListCheck,
  Plus, Pulse, Stopwatch,
} from "@gravity-ui/icons";
import Link from "next/link";
import {useEffect, useState} from "react";

import {formatDuration} from "../../../i18n/strings";
import {listVersions, versionUrl, type Version} from "../../../lib/artifacts";
import {artifactPage, threadProject} from "../../../lib/projects";
import {Snapshot} from "../../../components/artifact-snapshot";
import {Connectors, SourceSummary} from "../../../components/connectors";
import type {Connector} from "../../../lib/connectors";
import {Schedules} from "../../../components/schedules";
import {SectionPage} from "../../../components/section-page";
import {taskControl, type TaskAction, loadTasks, taskLabels as labels, type Task} from "../../../lib/tasks";

const statusStyles = {
  queued: {Icon: Clock, color: "bg-default text-muted"},
  running: {Icon: Pulse, color: "bg-[var(--cortex-tint)] text-[var(--cortex-ink)]"},
  waiting: {Icon: CircleQuestion, color: "bg-warning-soft text-warning-soft-foreground"},
  completed: {Icon: CircleCheck, color: "bg-success-soft text-success-soft-foreground"},
  failed: {Icon: CircleXmark, color: "bg-danger-soft text-danger-soft-foreground"},
  interrupted: {Icon: CircleExclamation, color: "bg-warning-soft text-warning-soft-foreground"},
  paused: {Icon: CirclePause, color: "bg-default text-muted"},
  pausing: {Icon: CirclePause, color: "bg-default text-muted"},
  cancelled: {Icon: CircleStop, color: "bg-default text-muted"},
};

function TaskStatus({status}: {status: Task["status"]}) {
  const {Icon, color} = statusStyles[status];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium ${color}`}>
      <Icon aria-hidden className="size-3.5" />{labels[status]}
    </span>
  );
}

function Timeline({task}: {task: Task}) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const {threadId, runId, endedAt} = task;
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    listVersions({threadId, runId}).then((result) => {
      if (!cancelled) {
        setVersions(result.versions);
        setError(false);
      }
    }).catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {cancelled = true;};
  }, [open, threadId, runId, endedAt]);

  const steps = task.timeline ?? [];
  const end = task.endedAt;
  return (
    <details className="group/record mt-1 text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="text-muted flex w-fit cursor-pointer list-none items-center gap-1 py-1.5 text-xs hover:text-[var(--cortex-ink)] [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3.5 group-open/record:rotate-90 motion-safe:transition-transform" />
        执行记录
        <span className="ml-0.5 tabular-nums">{steps.length + (end ? 1 : 0)}</span>
      </summary>
      {task.source && <SourceSummary source={task.source} />}
      <ol className="border-border mt-2 ml-1.5 border-l pl-4">
        {[...steps, ...(end ? [{at: end, label: labels[task.status]}] : [])].map((step, index) => (
          <li key={index} className="relative flex gap-3 pb-3 text-[13px] leading-5 last:pb-0">
            <span className="ring-surface absolute top-1.5 -left-[20.5px] size-2 rounded-full bg-[var(--cortex-ink)] ring-2" />
            <time className="text-muted shrink-0 tabular-nums">{new Date(step.at).toLocaleTimeString()}</time>
            <span className="min-w-0 wrap-anywhere">{step.label}</span>
          </li>
        ))}
      </ol>
      {error && <p className="text-danger py-2">加载成果失败，请重新展开记录。</p>}
      {open && versions.length > 0 && (
        <div className="bg-background mt-4 rounded-xl p-4">
          <Link href={artifactPage(threadProject(task.threadId))} className="inline-flex items-center gap-1 font-medium hover:underline">本次成果 <ArrowUpRight /></Link>
          {versions.map((item) => (
            <div key={item.id} className="mt-2">
              <a className="float-right ml-3 inline-flex items-center gap-1 text-[var(--cortex-ink)] hover:underline" href={versionUrl(item.id, task.threadId)} download><ArrowDownToLine />下载</a>
              <details>
                <summary className="cursor-pointer break-all">{item.path} · V{item.version}</summary>
                <Snapshot item={item} thread={task.threadId} />
              </details>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

function TaskControls({task, updated}: {task: Task; updated: (value: Task) => void}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function act(action: TaskAction) {
    setBusy(true);
    setError("");
    try {
      updated(await taskControl(task, action));
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  if (task.endedAt) return task.canRetry ? (
    <Link className="cortex-secondary" href={"/" + encodeURIComponent(task.threadId) + "?retry=" + encodeURIComponent(task.runId)}>
      编辑后重试
    </Link>
  ) : null;

  return <div className="flex flex-wrap items-center justify-end gap-2">
    {task.status === "waiting" ? (
      <Link className="cortex-secondary" href={"/" + encodeURIComponent(task.threadId)}>去确认</Link>
    ) : task.status === "paused" || task.status === "pausing" ? (
      <button className="cortex-secondary" disabled={busy} onClick={() => act("resume")}>
        {task.status === "paused" ? "继续" : "撤销暂停"}
      </button>
    ) : (
      <button className="cortex-secondary" disabled={busy} onClick={() => act("pause")}><CirclePause />暂停</button>
    )}
    <button className="text-danger hover:bg-danger-soft inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm"
      disabled={busy} onClick={() => act("stop")}><CircleStop />停止</button>
    {error && <p role="alert" className="text-danger text-xs">{error}</p>}
  </div>;
}

export default function TasksPage() {
  const [tab, setTab] = useState("执行记录");
  const [weekly, setWeekly] = useState<Connector>();
  const [plan, setPlan] = useState<{id: string; name: string} | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [filter, setFilter] = useState("全部");
  const [error, setError] = useState("");
  const [now, setNow] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        setTasks(await loadTasks(controller.signal));
        setNow(Date.now());
        setError("");
      } catch {
        if (!controller.signal.aborted) setError("任务列表加载失败，正在重试…");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 3000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const scoped = plan ? tasks?.filter(task => task.scheduleId === plan.id) : tasks;
  const visible = scoped?.filter((task) => filter === "全部" || labels[task.status] === filter);
  return (
    <SectionPage
      title="任务中心"
      description="关闭页面后任务继续执行。暂停在下一次模型或工具调用前生效。"
    >
      <div className="border-separator mb-5 flex gap-5 border-b">
        {["执行记录", "定时任务", "数据源"].map((label) => <button key={label} aria-pressed={tab === label}
          className="text-muted border-b-2 border-transparent pb-3 text-sm font-medium aria-pressed:border-[var(--cortex-ink)] aria-pressed:text-[var(--cortex-ink)]"
          onClick={() => { setTab(label); setWeekly(undefined); setPlan(null); }}>{label}</button>)}
      </div>
      {tab === "数据源" ? <Connectors weekly={item => {
        setWeekly(item); setTab("定时任务");
      }} /> : tab === "定时任务" ? <Schedules weekly={weekly} history={(id, name) => {
        setPlan({id, name}); setFilter("全部"); setTab("执行记录");
      }} /> : <div>
        {plan && <button className="cortex-secondary mb-3" onClick={() => setPlan(null)}>{plan.name} ×</button>}
        <div className="flex flex-wrap gap-1" role="group" aria-label="按状态筛选">
          {["全部", ...Object.values(labels)].map((label) => {
            const count = label === "全部" ? scoped?.length : scoped?.filter((task) => labels[task.status] === label).length;
            return (
              <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)} className="cortex-filter">
                {label}
                {!!count && <span className="text-xs tabular-nums">{count}</span>}
              </button>
            );
          })}
        </div>
        {error && <p role="alert" className="text-danger mt-4 text-sm">{error}</p>}
        {!tasks && !error && <p className="text-muted mt-8">正在加载任务…</p>}
        {visible?.length === 0 && (
          <div className="cortex-panel mt-5 flex flex-col items-center gap-3 px-4 py-16 text-center">
            <ListCheck className="size-9 text-[var(--cortex-ink)]" />
            <h2 className="font-medium">{tasks?.length ? "没有符合条件的任务" : "暂无任务"}</h2>
            <Link href="/new" className="cortex-secondary"><Plus />新建对话</Link>
          </div>
        )}
        <ul className="cortex-panel divide-separator mt-5 divide-y empty:hidden">
          {visible?.map((task) => (
            <li key={task.threadId + "/" + task.runId} className="flex flex-wrap items-start gap-x-2 px-4 pt-4 pb-3 @lg:px-6 @lg:pt-5 @lg:pb-4">
              <Link className="group min-w-0 flex-1" href={"/" + encodeURIComponent(task.threadId)}>
                <div className="flex flex-col items-start gap-2 @lg:flex-row @lg:items-center @lg:gap-3">
                  <TaskStatus status={task.status} />
                  <h2 className="line-clamp-2 min-w-0 font-medium wrap-anywhere group-hover:text-[var(--cortex-ink)]">{task.title}</h2>
                </div>
                {task.step && !task.endedAt && <p className="text-muted mt-2 text-sm wrap-anywhere">{task.step}</p>}
                <div className="text-muted mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
                  {task.scheduleId && <span>定时任务</span>}
                  <time>{new Date(task.startedAt).toLocaleString()}</time>
                  <span className="inline-flex items-center gap-1">
                    <Stopwatch aria-hidden className="size-3.5" />
                    {formatDuration(Math.max(0, (task.endedAt ?? now) - task.startedAt))}
                  </span>
                </div>
              </Link>
              <TaskControls task={task} updated={value => setTasks(rows => rows?.map(row =>
                row.threadId === value.threadId && row.runId === value.runId ? value : row) ?? null)} />
              <div className="w-full min-w-0">
                {task.connectorId && task.status === "failed" && <p className="text-danger mt-2 text-sm wrap-anywhere">
                  {task.timeline.at(-1)?.label}。请在定时任务中检查数据源后重新运行。
                </p>}
                {task.status === "interrupted" && (
                  <p className="bg-warning-soft text-warning-soft-foreground mt-3 rounded-lg px-3 py-2 text-sm">服务重启时任务尚未结束。请核对已生成的文件和操作记录，再决定是否重新提交。</p>
                )}
                <Timeline task={task} />
              </div>
            </li>
          ))}
        </ul>
      </div>}
    </SectionPage>
  );
}
