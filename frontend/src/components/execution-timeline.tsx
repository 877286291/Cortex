import {ArrowRotateRight, Check, ChevronDown, CircleExclamation, Clock, ListCheck, FileArrowDown, FileText, Globe, Magnifier, Pencil, Terminal} from "@gravity-ui/icons";
import {memo, useState} from "react";
import {executionGroups, type ExecutionGroup, type ExecutionStep} from "../lib/execution-steps";

const states = {
  returned: {icon: Check, text: "已完成", color: "text-[var(--cortex-success)]"},
  waiting: {icon: Clock, text: "待确认", color: "text-warning"},
  running: {icon: ArrowRotateRight, text: "执行中", color: "text-accent motion-safe:animate-spin"},
  rejected: {icon: CircleExclamation, text: "已拒绝", color: "text-muted"},
  timeout: {icon: Clock, text: "已超时", color: "text-warning"},
  failed: {icon: CircleExclamation, text: "执行失败", color: "text-warning"},
  incomplete: {icon: CircleExclamation, text: "未完成", color: "text-muted"},
};

const icons: Record<string, typeof FileText> = {
  read: FileText, write: Pencil, edit: Pencil, exec: Terminal, present_files: FileArrowDown,
  webSearch: Magnifier, fetchWeb: Globe, browser: Globe,
};

function StepRow({group}: {group: ExecutionGroup}) {
  const [open, setOpen] = useState(false);
  const first = group[0];
  const multiple = group.length > 1;
  const {icon: Status, color, text} = states[first.state];
  const Tool = Object.hasOwn(icons, first.tool) ? icons[first.tool] : FileText;
  const details = [...new Set(group.flatMap(step => step.hosts ?? []))];
  const hint = details.length ? details.slice(0, 2).join("、") + (details.length > 2 ? ` 等 ${details.length} 个站点` : "") : first.detail;
  const label = <>
    <span className="shrink-0 font-medium">{first.label}</span>
    {multiple && <span className="text-muted inline-flex shrink-0 items-center gap-1 text-xs">
      {group.length} 次<ChevronDown aria-hidden className={`size-3 motion-safe:transition-transform ${open ? "rotate-180" : ""}`} />
    </span>}
    {hint && !open && <span dir="auto" title={hint} className="text-muted truncate text-xs">{hint}</span>}
  </>;
  return (
    <li className="relative min-w-0 not-last:before:absolute not-last:before:top-[29px] not-last:before:-bottom-[7px] not-last:before:left-2 not-last:before:w-px not-last:before:bg-border">
      <div className="flex min-h-9 min-w-0 items-center gap-2.5">
        <Tool aria-hidden className={`size-4 shrink-0 ${first.state === "running" ? "text-foreground" : "text-muted"}`} />
        {multiple ? <button type="button" className="hover:bg-surface-secondary -mx-1 flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left"
          aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
          : <div className="flex min-w-0 items-center gap-2">{label}</div>}
        <Status aria-hidden className={`size-3.5 shrink-0 ${color}`} />
        <span className={first.state === "returned" ? "sr-only" : "text-muted shrink-0 text-xs"}>{first.reason ?? text}</span>
      </div>
      {multiple && open && <ol className="text-muted space-y-1 pb-2 pl-7 text-xs leading-5">
        {group.map((step, index) => <li key={step.id} className="flex gap-3">
          <span className="shrink-0 tabular-nums">第 {index + 1} 次</span>
          <span className="min-w-0 wrap-anywhere">{step.detail || text}</span>
        </li>)}
      </ol>}
    </li>
  );
}

export const ExecutionTimeline = memo(function ExecutionTimeline({steps, streaming}: {
  steps: readonly ExecutionStep[];
  streaming: boolean;
}) {
  const [open, setOpen] = useState<boolean>();
  const [showAll, setShowAll] = useState(false);
  const active = steps.find(step => step.state === "waiting") ?? steps.find(step => step.state === "running");
  // A run can have no active tool between consecutive calls.
  const expanded = open ?? streaming;
  const title = active ? states[active.state].text : "执行记录";
  const rejected = steps.filter(step => step.state === "rejected").length;
  const incomplete = steps.filter(step => step.state === "incomplete").length;
  const groups = expanded ? executionGroups(steps) : [];
  // Keep pending actions and errors visible even in a long run.
  const firstUnfinished = groups.findIndex(group => group[0].state !== "returned");
  const hidden = Math.max(0, Math.min(groups.length - 4, firstUnfinished < 0 ? groups.length : firstUnfinished));
  const earlier = groups.slice(0, hidden).reduce((total, group) => total + group.length, 0);
  const done = steps.filter(step => step.state === "returned").length;
  return (
    <section aria-label="执行记录" className="cortex-execution min-w-0 text-[13px]">
      <button type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)}
        className="flex cursor-pointer flex-wrap items-center text-left">
        <ListCheck aria-hidden className="size-4" />
        <span>{title}</span>
        <span className="text-muted text-xs tabular-nums">{active ? `已完成 ${done}/${steps.length} 步` : `· ${steps.length} 步`}</span>
        {rejected > 0 && <span className="text-xs tabular-nums">· {rejected} 步已拒绝</span>}
        {incomplete > 0 && <span className="text-xs tabular-nums">· {incomplete} 步未完成</span>}
        <ChevronDown aria-hidden className={`size-3.5 motion-safe:transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && <div className="mt-1 min-w-0">
        {earlier > 0 && <button type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}
          className="text-muted hover:text-foreground cursor-pointer py-1 pl-7 text-xs">
          {showAll ? "收起" : "展开"}较早的 {earlier} 步
        </button>}
        <ol>{groups.slice(showAll ? 0 : hidden).map(group => <StepRow key={group[0].id} group={group} />)}</ol>
      </div>}
    </section>
  );
});
