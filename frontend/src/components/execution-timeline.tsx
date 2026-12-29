import {ArrowRotateRight, ChevronDown, CircleCheckFill, CircleExclamation, Clock, ListCheck, FileArrowDown, FileText, Globe, Pencil, Terminal} from "@gravity-ui/icons";
import {memo, useState} from "react";
import type {ExecutionStep} from "../lib/execution-steps";

const states = {
  returned: {icon: CircleCheckFill, text: "已返回", color: "text-[var(--cortex-success)]"},
  waiting: {icon: Clock, text: "待确认", color: "text-warning"},
  running: {icon: ArrowRotateRight, text: "执行中", color: "text-accent motion-safe:animate-spin"},
  rejected: {icon: CircleExclamation, text: "已拒绝", color: "text-muted"},
  timeout: {icon: Clock, text: "已超时", color: "text-warning"},
  failed: {icon: CircleExclamation, text: "异常", color: "text-danger"},
  incomplete: {icon: CircleExclamation, text: "未完成", color: "text-muted"},
};

const icons = new Map(Object.entries({
  read: FileText, write: Pencil, edit: Pencil, exec: Terminal, present_files: FileArrowDown,
  webSearch: Globe, fetchWeb: Globe, browser: Globe,
}));

export const ExecutionTimeline = memo(function ExecutionTimeline({steps}: {
  steps: readonly ExecutionStep[];
}) {
  const [open, setOpen] = useState<boolean>();
  const active = steps.find((step) => step.state === "waiting" || step.state === "running");
  const problem = steps.find(step => step.state !== "returned");
  const status = active ?? problem;
  const expanded = open ?? Boolean(status);
  const title = status ? states[status.state].text : "执行记录";

  return (
    <section aria-label="执行记录" className="cortex-execution min-w-0">
      <button type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)}
        className="text-muted hover:text-foreground flex cursor-pointer items-center gap-2 text-left text-sm">
        <ListCheck aria-hidden className="size-4" />
        <span>{title}</span>
        <span className="text-muted text-xs tabular-nums">{steps.length} 步</span>
        <ChevronDown className={`text-muted size-3.5 motion-safe:transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && (
        <ol className="border-border bg-surface mt-2 max-h-60 overflow-y-auto overscroll-contain rounded-xl border px-4 py-1">
          {steps.map((step) => {
            const {icon: Icon, color, text} = states[step.state];
            const ToolIcon = icons.get(step.tool) ?? FileText;
            return (
              <li key={step.id} className="relative flex items-center gap-3 py-2.5 text-[14px]">
                <span className="bg-border absolute top-1/2 left-2 h-full w-px [li:last-child_&]:hidden" />
                <Icon aria-hidden className={`bg-surface relative size-4 shrink-0 rounded-full ${color}`} />
                <span className="bg-surface-secondary grid size-8 shrink-0 place-items-center rounded-lg">
                  <ToolIcon aria-hidden className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <span className="wrap-anywhere font-medium">{step.label}</span>
                  {step.detail && <span className="text-muted block truncate text-xs" title={step.detail}>{step.detail}</span>}
                </div>
                <span className={step.state === "returned" ? "sr-only" : "text-muted shrink-0 text-xs"}>{text}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
});
