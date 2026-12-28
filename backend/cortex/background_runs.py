"""Durable queue with process-local streaming. An SSE consumer owns only its read cursor."""
from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import time
import sqlite3
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import AsyncIterator, Callable

from . import config, identity, projects, task_store
from .agui_replay import HISTORY, _run_prefix, _seed_history_from_store, history_key

active: dict[tuple[str, str], Run] = {}
slots = asyncio.Semaphore(config.TASK_CONCURRENCY)


def event(data: dict) -> str:
    return "data: " + json.dumps(data, ensure_ascii=False) + "\n\n"


@dataclass
class Run:
    uid: str
    thread: str
    run_id: str
    title: str
    started: int = field(default_factory=lambda: int(time.time() * 1000))
    status: str = "queued"
    step: str = ""
    ended: int | None = None
    prefix: list[dict] = field(default_factory=list)
    chunks: list[str] = field(default_factory=list)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    worker: asyncio.Task | None = None
    stopping: bool = False
    replacing: bool = False

    timeline: list[dict] = field(default_factory=list)
    pending: set[str] = field(default_factory=set)
    shutting_down: bool = False

    def mark(self, label: str):
        self.timeline.append({"at": int(time.time() * 1000), "label": label})
        self.timeline = self.timeline[-100:]

    def summary(self):
        return dict(threadId=self.thread, runId=self.run_id, title=self.title, status=self.status,
                    step=self.step, startedAt=self.started, endedAt=self.ended, timeline=list(self.timeline))

    def publish(self, chunk: str):
        if chunk.startswith("data: "):
            data = json.loads(chunk[6:])
            kind = data["type"]
            if kind == "RUN_FINISHED":
                self.status = "cancelled" if (data.get("outcome") or {}).get("type") == "cancelled" else "completed"
            elif kind == "RUN_ERROR":
                self.status = "failed"
            elif kind in ("TOOL_APPROVAL_REQUEST", "TOOL_QUESTION_REQUEST"):
                self.pending.add(data.get("toolCallId", ""))
                self.mark("等待授权" if kind == "TOOL_APPROVAL_REQUEST" else "等待回答")
                self.status = "waiting"
            elif kind == "TOOL_CALL_START":
                self.step = data.get("toolCallName", "")
                self.mark("调用 " + self.step)
            elif kind == "TOOL_CALL_RESULT":
                self.pending.discard(data.get("toolCallId", ""))
                self.mark("工具返回结果")
                self.step = ""
                self.status = "waiting" if self.pending else "running"
        self.chunks.append(chunk)
        self.changed.set()

    def stop(self):
        self.stopping = True
        if self.ready.is_set() and self.worker and self.status in ("queued", "running", "waiting"):
            self.worker.cancel()

    async def produce(self, body: dict, source: Callable[..., AsyncIterator[str]]):
        acquired = False
        try:
            if self.thread.startswith("proj-"):
                scope = await asyncio.to_thread(projects.for_thread, self.uid, self.thread, self.title)
                identity.set_project(scope)
            await _seed_history_from_store(self.thread)
            self.replacing = bool(body.get("regenerate"))
            self.prefix = _run_prefix(HISTORY.get(history_key(self.thread)), body)
            self.ready.set()
            if self.stopping:
                raise asyncio.CancelledError
            await slots.acquire()
            acquired = True
            self.status = "running"
            self.mark("开始执行")
            # Commit dispatch before invoking the agent. Only queued requests
            # are ever eligible for automatic replay.
            task_store.save(self.uid, self.summary())
            async for chunk in source(self.thread, self.run_id, body):
                last = self.timeline[-1]
                self.publish(chunk)
                if self.timeline[-1] is not last:
                    task_store.save(self.uid, self.summary())
            if self.status in ("running", "waiting"):
                raise RuntimeError("missing terminal event")
        except asyncio.CancelledError:
            self.publish(event({"type": "RUN_FINISHED", "runId": self.run_id,
                                "threadId": self.thread, "outcome": {"type": "cancelled"}}))
        except Exception:
            logging.exception("Agent run failed")
            self.publish(event({"type": "RUN_ERROR", "message": "任务执行失败，请重试"}))
        finally:
            if acquired:
                slots.release()
            self.ended = int(time.time() * 1000)
            if not self.shutting_down or self.status in ("completed", "failed"):
                try:
                    task_store.save(self.uid, self.summary())
                except Exception:
                    logging.exception("Failed to persist task outcome")
            active.pop((self.uid, self.thread), None)
            self.ready.set()
            self.changed.set()

    async def stream(self, replay=False):
        if replay:
            await self.ready.wait()
            for data in self.prefix:
                yield event(data)
            yield event({"type": "RUN_ATTACHED", "runId": self.run_id, "replacing": self.replacing})
        cursor = 0
        while True:
            while cursor < len(self.chunks):
                cursor += 1
                yield self.chunks[cursor - 1]
            if self.ended is not None:
                return
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), timeout=12)
            except asyncio.TimeoutError:
                yield ": keepalive\n\n"


def start(uid: str, thread: str, run_id: str, body: dict, source, restored=None) -> Run:
    key = (uid, thread)
    if key in active:
        raise ValueError("该会话已有任务正在执行")
    title = next((str(m.get("content") or "")[:100] for m in reversed(body.get("messages") or [])
                  if m.get("role") == "user"), "")
    run = Run(uid, thread, run_id, title or "未命名任务")
    if restored:
        run.started = restored["startedAt"]
        run.timeline = restored["timeline"]
        run.mark("恢复排队")
    else:
        run.mark("进入队列")
        try:
            task_store.enqueue(uid, run.summary(), {"name": identity.user_name(), "body": body})
        except sqlite3.IntegrityError as exc:
            raise ValueError("该任务已提交") from exc
    active[key] = run
    run.worker = asyncio.create_task(run.produce(body, source))
    return run


async def forget(uid: str, thread: str | None = None):
    """Deleting a conversation also removes its live task and replay data."""
    matching = [run for run in active.values()
                if run.uid == uid and (thread == run.thread if thread else not run.thread.startswith("proj-"))]
    for run in matching:
        run.stop()
    await asyncio.gather(*(run.worker for run in matching if run.worker), return_exceptions=True)
    HISTORY.forget(uid, thread)
    await asyncio.to_thread(task_store.delete, uid, thread)


@asynccontextmanager
async def scheduler(source):
    """One worker owns the journal and all live SSE subscriptions."""
    import fcntl
    global slots
    config.TASK_DB.parent.mkdir(parents=True, exist_ok=True)
    with open(str(config.TASK_DB) + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        slots = asyncio.Semaphore(config.TASK_CONCURRENCY)
        queued = await asyncio.to_thread(task_store.initialize)
        try:
            for uid, summary, request in queued:
                context = contextvars.copy_context()
                context.run(identity.set_identity, uid, request["name"], True)
                context.run(start, uid, summary["threadId"], summary["runId"],
                            request["body"], source, summary)
            yield
        finally:
            jobs = list(active.values())
            for job in jobs:
                job.shutting_down = not job.stopping and job.status in ("queued", "running", "waiting")
                job.stop()
            await asyncio.gather(*(job.worker for job in jobs if job.worker), return_exceptions=True)
