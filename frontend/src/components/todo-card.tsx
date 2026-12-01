"use client";

import {Circle, CircleCheck, Clock} from "@gravity-ui/icons";
import {memo} from "react";

import type {TodoItem} from "../lib/api";

/**
 * One timeline row: status icon on the left rail + step text.
 *
 * Rail geometry: rows are py-1.5 (6px) and icons mt-0.5 (2px), so an icon
 * spans y=8..24 within its row and the next row's icon starts 14px below the
 * row bottom (6px padding + 2px margin). The segment below (top-6, bottom:-14)
 * bridges exactly icon-bottom to next-icon-top, so it never overlaps an icon
 * (no background masking needed for the hollow circles).
 */
const TodoRow = memo(function TodoRow({last, todo}: {last: boolean; todo: TodoItem}) {
  const {status, text} = todo;
  return (
    <li className="relative flex items-start gap-2.5 py-1.5">
      {!last ? (
        <span
          aria-hidden
          className="bg-border absolute left-2 top-6 w-px -translate-x-1/2"
          style={{bottom: -14}}
        />
      ) : null}
      {status === "done" ? (
        <CircleCheck className="text-success mt-0.5 size-4 shrink-0" />
      ) : status === "in_progress" ? (
        <Clock className="text-accent mt-0.5 size-4 shrink-0 animate-pulse" />
      ) : (
        <Circle className="text-muted mt-0.5 size-4 shrink-0 opacity-60" />
      )}
      <span
        className={
          status === "done"
            ? "text-foreground text-sm"
            : status === "in_progress"
              ? "text-foreground text-sm font-medium"
              : "text-muted text-sm"
        }
      >
        {text}
      </span>
    </li>
  );
});

/**
 * The agent's TODO checklist, rendered inside the assistant reply (the run's
 * activity message). Timeline style: a status header (e.g. "任务 2 正在执行中"
 * — the in-progress step's 1-based index) above the step list, with a vertical
 * rail connecting the status icons (done = check, in-progress = clock,
 * pending = hollow circle). Updated in place as TODO_UPDATE frames arrive;
 * history replay rebuilds the same card, so the thread shows the final state
 * of each run where the work happened.
 */
export function TodoCard({todos}: {todos: readonly TodoItem[]}) {
  if (!todos.length) return null;
  const done = todos.filter((t) => t.status === "done").length;
  const current = todos.findIndex((t) => t.status === "in_progress");
  const allDone = done === todos.length;
  return (
    <div className="w-full">
      <div className="relative flex items-center gap-2.5">
        {/* Rail stub from the header icon down to the first step icon. */}
        {!allDone ? (
          <span
            aria-hidden
            className="bg-border absolute left-2 top-4 w-px -translate-x-1/2"
            style={{bottom: -8}}
          />
        ) : null}
        {allDone ? (
          <CircleCheck className="text-success size-4 shrink-0" />
        ) : (
          <Clock className="text-accent size-4 shrink-0" />
        )}
        <span className="text-foreground text-sm font-medium">
          {allDone
            ? "任务已完成"
            : current >= 0
              ? `任务 ${current + 1} 正在执行中`
              : "任务待执行"}
        </span>
      </div>
      <ul>
        {todos.map((t, i) => (
          <TodoRow
            key={`${i}-${t.status}-${t.text}`}
            last={i === todos.length - 1}
            todo={t}
          />
        ))}
      </ul>
    </div>
  );
}
