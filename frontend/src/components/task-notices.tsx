"use client";

import {Bell, Xmark} from "@gravity-ui/icons";
import {Button, Popover} from "@heroui/react";
import Link from "next/link";
import {usePathname} from "next/navigation";
import {useEffect, useState} from "react";

import {UsageLine} from "./task-settings";
import {useCortex} from "../lib/cortex-context";
import {loadTasks, markRead, taskLabels, type Task} from "../lib/tasks";

export function TaskNotices() {
  const {user} = useCortex();
  return user ? <Inbox key={user.id} /> : null;
}

function Inbox() {
  const [items, setItems] = useState<Task[]>([]);
  const [open, setOpen] = useState(false);
  const path = usePathname();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const unread = await loadTasks(controller.signal, true);
        if (controller.signal.aborted) return;
        const current = unread.filter((task) => path === "/" + encodeURIComponent(task.threadId));
        setItems(unread.filter((task) => !current.includes(task)));
        if (document.visibilityState === "visible") await Promise.allSettled(current.map(markRead));
      } catch {
        // Retain the last successful response during a temporary disconnect.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 8000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path]);

  if (!items.length) return null;
  const dismiss = (task: Task) => {
    if (items.length === 1) setOpen(false);
    setItems((rows) => rows.filter((item) => item.runId !== task.runId));
    void markRead(task).catch(() => undefined);
  };

  // Keep the inbox in the navbar so pending notices never cover Send/Stop.
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" aria-label={`${items.length} 条任务通知`} className="gap-1 px-2">
        <Bell className="size-4" />
        <span className="bg-accent text-accent-foreground min-w-4 rounded-full px-1 text-xs" role="status">
          {items.length}
        </span>
      </Button>
      <Popover.Content placement="bottom end">
        <Popover.Dialog aria-label="任务通知" className="max-h-[65svh] w-80 max-w-[85vw] overflow-y-auto p-2">
          {items.map((task) => (
            <div key={task.runId} className="hover:bg-default flex items-center gap-2 rounded-xl px-3 py-2">
              <div className="min-w-0 flex-1 text-sm">
                <Link className="block" href={"/" + encodeURIComponent(task.threadId)}
                  onClick={() => { setOpen(false); dismiss(task); }}>
                  <strong>{task.trigger ? task.trigger + " · " : "任务"}{taskLabels[task.status]}</strong>
                  <p className="text-muted truncate">{task.title}</p>
                  <UsageLine usage={task.usage} />
                </Link>
                {task.canRetry && <Link className="text-accent mt-1 inline-block hover:underline"
                  href={"/" + encodeURIComponent(task.threadId) + "?retry=" + encodeURIComponent(task.runId)}
                  onClick={() => { setOpen(false); dismiss(task); }}>
                  编辑后重试
                </Link>}
              </div>
              <button onClick={() => dismiss(task)} aria-label="标记为已读" className="hover:bg-surface rounded-full p-2"><Xmark /></button>
            </div>
          ))}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
