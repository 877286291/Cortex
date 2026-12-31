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

from . import budget, config, connectors, identity, projects, schedules, task_store
from .agui_replay import HISTORY, _run_history, _seed_history_from_store, history_key

active: dict[tuple[str, str], Run] = {}
slots = asyncio.Semaphore(config.TASK_CONCURRENCY)


_current = contextvars.ContextVar("current_run", default=None)


def current_run():
    return _current.get()


def connected_data():
    run = _current.get()
    return run.snapshot if run else None


async def checkpoint():
    job = _current.get()
    if job and (job.pausing or not job.holding_slot):
        await job.checkpoint()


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
    suffix: list[dict] = field(default_factory=list)
    chunks: list[str] = field(default_factory=list)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    worker: asyncio.Task | None = None
    stopping: bool = False
    replacing: bool = False

    timeline: list[dict] = field(default_factory=list)
    pending: set[str] = field(default_factory=set)
    shutting_down: bool = False
    dispatched: bool = False
    pausing: bool = False
    holding_slot: bool = False
    resumed: asyncio.Event = field(default_factory=asyncio.Event)
    gate: asyncio.Lock = field(default_factory=asyncio.Lock)

    schedule_id: str | None = None
    connector_id: str | None = None
    meter: budget.Meter | None = None
    trigger: str | None = None
    watch_path: str | None = None
    snapshot: dict | None = field(default=None, repr=False)

    recovery: dict | None = field(default=None, repr=False)
    original: dict | None = field(default=None, repr=False)
    restarts: int = 0

    def disable_recovery(self):
        # Synchronous commit before dispatch, including parallel sibling calls.
        if self.recovery is not None:
            task_store.save(self.uid, self.summary())
            self.recovery = None
        self.original = None

    def save_progress(self, progress):
        if not self.original or not progress or self.stopping or self.restarts >= 2:
            return
        payload = dict(name=identity.user_name(), body=self.original, progress=progress, restarts=self.restarts)
        if len(json.dumps(payload, ensure_ascii=False).encode()) > 512 * 1024:
            return
        self.recovery = payload
        self.persist()

    def control(self, action):
        if self.stopping or self.ended or self.status not in ("queued", "running", "pausing", "paused", "waiting"):
            raise ValueError("任务已结束")
        if action == "stop":
            self.disable_recovery()
            self.mark("请求停止")
            self.stop()
            return
        if action == "pause" and not self.pausing and not self.pending:
            self.pausing = True
            self.resumed.clear()
            self.status = "pausing" if self.dispatched else "paused"
            self.mark("请求暂停" if self.dispatched else "排队已暂停")
        elif action == "resume" and self.pausing:
            self.pausing = False
            self.resumed.set()
            self.status = ("waiting" if self.pending else "running") if self.holding_slot else "queued"
            self.mark("继续执行" if self.holding_slot else "重新排队")
        else:
            raise ValueError("任务状态已变化，请刷新后重试")
        self.persist()

    def persist(self):
        if self.dispatched:
            task_store.save(self.uid, self.summary(), self.recovery)
        else:
            task_store.save_queued(self.uid, self.summary())

    async def checkpoint(self):
        # Parallel tools share one permit. Reacquire it once for the whole run.
        async with self.gate:
            while self.pausing or not self.holding_slot:
                if self.pausing:
                    self.release_slot()
                    if self.status != "paused":
                        self.status = "paused"
                        self.mark("已暂停")
                        self.persist()
                    await self.resumed.wait()
                    continue
                await slots.acquire()
                self.holding_slot = True
            if self.dispatched and self.status == "queued":
                self.status = "waiting" if self.pending else "running"
                self.mark("已恢复执行")
                self.persist()

    def release_slot(self):
        if self.holding_slot:
            slots.release()
            self.holding_slot = False

    def mark(self, label: str):
        self.timeline.append({"at": int(time.time() * 1000), "label": label})
        self.timeline = self.timeline[-100:]

    def summary(self):
        provenance = connectors.provenance(self.snapshot) if self.snapshot else {}
        return dict(threadId=self.thread, runId=self.run_id, title=self.title, status=self.status,
                    step=self.step, startedAt=self.started, endedAt=self.ended, timeline=list(self.timeline),
                    **({"usage": self.meter.summary()} if self.meter else {}),
                    **({"trigger": self.trigger, "watchPath": self.watch_path} if self.trigger else {}),
                    **({"scheduleId": self.schedule_id} if self.schedule_id else {}),
                    **({"connectorId": self.connector_id} if self.connector_id else {}),
                    **({"source": provenance} if provenance else {}))

    def publish(self, chunk: str):
        if chunk.startswith("data: "):
            data = json.loads(chunk[6:])
            kind = data["type"]
            if self.meter and kind in ("RUN_FINISHED", "RUN_ERROR"):
                data.setdefault("metadata", {})["usage"] = self.meter.summary()
                chunk = event(data)
            if kind == "RUN_FINISHED":
                acceptance = (data.get("metadata") or {}).get("acceptance") or {}
                if (data.get("outcome") or {}).get("type") == "cancelled":
                    self.status = "cancelled"
                elif acceptance.get("status") == "incomplete":
                    outcome = acceptance.get("outcome")
                    self.status = outcome if outcome in task_store.INCOMPLETE else "unverified"
                else:
                    self.status = "completed"
            elif kind == "RUN_ERROR":
                self.status = "failed"
                if self.schedule_id and data.get("message"):
                    self.mark(str(data["message"])[:300])
            elif kind in ("TOOL_APPROVAL_REQUEST", "TOOL_QUESTION_REQUEST"):
                self.pending.add(data.get("toolCallId", ""))
                self.mark("等待授权" if kind == "TOOL_APPROVAL_REQUEST" else "等待回答")
                if not self.pausing:
                    self.status = "waiting"
            elif kind == "TOOL_CALL_START":
                self.step = data.get("toolCallName", "")
                self.mark("调用 " + self.step)
            elif kind == "TOOL_CALL_RESULT":
                self.pending.discard(data.get("toolCallId", ""))
                self.mark("工具返回结果")
                self.step = ""
                if not self.pausing:
                    self.status = "waiting" if self.pending else "running"
        self.chunks.append(chunk)
        self.changed.set()

    def stop(self):
        self.stopping = True
        if self.ready.is_set() and self.worker and self.status in ("queued", "running", "waiting", "paused", "pausing"):
            self.worker.cancel()

    async def produce(self, body: dict, source: Callable[..., AsyncIterator[str]]):
        _current.set(self)
        identity.set_scheduled(bool(self.schedule_id))
        try:
            if self.thread.startswith("proj-"):
                if self.schedule_id:
                    await asyncio.to_thread(projects.new_thread, self.uid, self.thread.rsplit("-", 1)[0],
                                            scheduled_id=self.thread)
                scope = await asyncio.to_thread(projects.for_thread, self.uid, self.thread, self.title)
                identity.set_project(scope)
            await _seed_history_from_store(self.thread)
            self.replacing = bool(body.get("regenerate"))
            self.prefix, self.suffix = _run_history(HISTORY.get(history_key(self.thread)), body)
            self.ready.set()
            if self.stopping:
                raise asyncio.CancelledError
            await self.checkpoint()
            if self.thread.startswith("proj-"):
                # Settings may have changed while this job was queued.
                identity.set_project(await asyncio.to_thread(projects.for_thread, self.uid, self.thread))
                await self.checkpoint()
            self.dispatched = True
            self.status = "running"
            self.mark("开始执行")
            if not self.schedule_id and not self.replacing:
                self.original = body
            self.persist()
            if self.meter:
                self.meter.start = time.monotonic()
            if self.meter and self.meter.limits.timeoutSeconds:
                remaining = self.meter.limits.timeoutSeconds - self.meter.elapsed / 1000
                try:
                    await asyncio.wait_for(self.execute(body, source), timeout=remaining)
                except asyncio.TimeoutError:
                    self.meter.reject("时间")
            else:
                await self.execute(body, source)
        except budget.BudgetExceeded as exc:
            self.publish(event({"type": "RUN_ERROR", "message": str(exc)}))
        except connectors.SourceError as exc:
            self.publish(event({"type": "RUN_ERROR", "message": str(exc)}))
        except asyncio.CancelledError:
            self.publish(event({"type": "RUN_FINISHED", "runId": self.run_id,
                                "threadId": self.thread, "outcome": {"type": "cancelled"}}))
        except Exception:
            logging.exception("Agent run failed")
            self.publish(event({"type": "RUN_ERROR", "message": "任务执行失败，请重试"}))
        finally:
            self.release_slot()
            self.original = self.recovery = None
            if self.snapshot is not None:
                # Release private records even when a slow SSE consumer retains this Run.
                self.snapshot = dict(self.snapshot)
            if self.meter:
                self.meter.elapsed = self.meter.summary()["elapsedMs"]
                self.meter.start = None
            self.ended = int(time.time() * 1000)
            if not self.shutting_down or self.status in task_store.FINISHED | {"failed"}:
                try:
                    task_store.save(self.uid, self.summary())
                except Exception:
                    logging.exception("Failed to persist task outcome")
            active.pop((self.uid, self.thread), None)
            self.ready.set()
            self.changed.set()

    async def execute(self, body, source):
        if self.connector_id:
            project = (identity.project() or {}).get("id")
            self.mark("读取外部数据源")
            self.snapshot = await connectors.read(self.uid, self.connector_id, project)
            if "rowCount" in self.snapshot:
                self.mark(f"已读取 {self.snapshot['name']}，共 {self.snapshot['rowCount']} 行")
            else:
                self.mark(f"已读取 {self.snapshot['repository']} 最近更新的 {self.snapshot['updated']} 条议题")
            await self.checkpoint()
            await asyncio.to_thread(connectors.lookup, self.uid, self.connector_id, project)
            self.persist()
        async for chunk in source(self.thread, self.run_id, body):
            last = self.timeline[-1]
            self.publish(chunk)
            if self.timeline[-1] is not last:
                self.persist()
        if self.status not in task_store.FINISHED | {"failed", "cancelled"}:
            raise RuntimeError("missing terminal event")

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
                if replay and self.status in task_store.FINISHED:
                    for data in self.suffix:
                        yield event(data)
                return
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), timeout=12)
            except asyncio.TimeoutError:
                yield ": keepalive\n\n"


def start(uid: str, thread: str, run_id: str, body: dict, source, restored=None, fresh=False, recovery=None) -> Run:
    key = (uid, thread)
    if key in active:
        raise ValueError("该会话已有任务正在执行")
    title = next((str(m.get("content") or "")[:100] for m in reversed(body.get("messages") or [])
                  if m.get("role") == "user"), "")
    run = Run(uid, thread, run_id, title or "未命名任务")
    if body.get("budget") is not None:
        run.meter = budget.Meter(budget.Limits.model_validate(body["budget"]), (restored or {}).get("usage"))
    if restored:
        run.schedule_id = restored.get("scheduleId")
        if run.schedule_id:
            run.connector_id = restored.get("connectorId")
            run.trigger = restored.get("trigger")
            run.watch_path = restored.get("watchPath")
        run.title = restored["title"]
        run.started = restored["startedAt"]
        run.timeline = restored["timeline"]
        if recovery:
            run.restarts = recovery.get("restarts", 0) + 1
            run.recovery = dict(recovery, restarts=run.restarts)
            run.mark("服务重启，检查上次只读进度")
        if restored["status"] == "paused":
            run.pausing = True
            run.status = "paused"
            run.mark("服务重启，保持暂停")
        elif not fresh:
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


def dispatch(queued, source, fresh=False):
    for uid, summary, request in queued:
        context = contextvars.Context()
        context.run(identity.set_identity, uid, request["name"], True)
        context.run(start, uid, summary["threadId"], summary["runId"],
                    request["body"], source, summary, fresh, request if request.get("progress") else None)


async def poll_schedules(source, *, changes=False):
    while True:
        try:
            queued = await schedules.claim_changes() if changes else await asyncio.to_thread(schedules.claim_due)
            dispatch(queued, source, fresh=True)
        except Exception:
            logging.exception("定时任务调度失败")
        await asyncio.sleep(2)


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
        dispatch(queued, source)
        pollers = [asyncio.create_task(poll_schedules(source, changes=changes)) for changes in (False, True)]
        try:
            yield
        finally:
            for poller in pollers:
                poller.cancel()
            await asyncio.gather(*pollers, return_exceptions=True)
            jobs = list(active.values())
            for job in jobs:
                job.shutting_down = not job.stopping and job.status in ("queued", "running", "waiting", "paused", "pausing")
                job.stop()
            await asyncio.gather(*(job.worker for job in jobs if job.worker), return_exceptions=True)
