"use client";

import {Circle, CircleCheck, Clock, ChevronDown, ChevronUp} from "@gravity-ui/icons";
import {memo, useEffect, useState} from "react";

import {chatStrings} from "../i18n/strings";
import type {ThreadTodos} from "../lib/agui-chat";
import type {TodoItem} from "../lib/api";

/**
 * One timeline row: status icon on the left rail + step text.
 *
 * Rail geometry: rows are py-1.5 (6px) and icons mt-0.5 (2px), so an icon
 * spans y=8..24 within its row and the next row's icon starts 14px below the
 * row bottom (6px padding + 2px margin). The segment below (top-6, bottom:-14)
 * bridges exactly icon-bottom to next-icon-top, so it never overlaps an icon.
 */
const TaskRow = memo(function TaskRow({last, todo}: {last: boolean; todo: TodoItem}) {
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
            ? "text-muted line-through text-sm"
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
 * The agent's TODO checklist, docked above the composer (not in the thread).
 * Shows the thread's NEWEST list (latestTodosInfo): TODO_UPDATE frames update
 * the run's activity message in place, so the panel tracks progress live and
 * keeps the finished list after the run ends. Collapsible via the header;
 * a fresh list (new activity message) starts expanded.
 */
export function TaskPanel({info}: {info: ThreadTodos}) {
  const [expanded, setExpanded] = useState(true);

  // A new list belongs to a new run — start it expanded. Manual toggles are
  // remembered for the lifetime of the current list.
  useEffect(() => {
    setExpanded(true);
  }, [info.key]);

  const {key, todos} = info;
  const done = todos.filter((t) => t.status === "done").length;
  const allDone = done === todos.length;

  return (
    <div className="border-border bg-surface w-full overflow-hidden rounded-xl border">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="hover:bg-foreground/5 flex w-full items-center gap-2 px-3.5 py-2.5 text-left"
      >
        <span className="text-foreground text-sm font-medium">
          {chatStrings.taskPanel.title}
        </span>
        <span className="text-muted text-sm tabular-nums">
          {done}/{todos.length}
        </span>
        <span className="text-muted ml-auto shrink-0">
          {expanded ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
        </span>
      </button>
      {expanded ? (
        <div className="max-h-48 overflow-y-auto px-3.5 pb-3">
          <p className="text-muted mb-1 text-xs">
            {allDone
              ? chatStrings.taskPanel.allDone
              : chatStrings.taskPanel.progress(done, todos.length)}
          </p>
          <ul>
            {todos.map((t, i) => (
              <TaskRow
                key={`${key}-${i}-${t.status}-${t.text}`}
                last={i === todos.length - 1}
                todo={t}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
