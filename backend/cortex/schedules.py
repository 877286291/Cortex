"""Owner-scoped wall-clock schedules backed by the task journal."""
import asyncio
import datetime as dt
import hashlib
import json
import logging
import os
import sqlite3
import stat
import time
from pathlib import PurePosixPath
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, model_validator

from . import connectors, files, projects, task_store
from .acting import resolve_identity
from .budget import Limits

router = APIRouter(prefix="/agent/schedules")


class Schedule(BaseModel, extra="forbid", str_strip_whitespace=True):
    name: str = Field(min_length=1, max_length=80)
    prompt: str = Field(min_length=1, max_length=16000)
    projectId: str | None = None
    connectorId: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    frequency: Literal["once", "daily", "weekdays", "weekly", "change"]
    budget: Limits | None = None
    intervalMinutes: int = Field(default=15, ge=1, le=1440)
    watchPath: str | None = Field(default=None, min_length=1, max_length=500)
    watchEvent: Literal["change", "created", "modified", "deleted"] = "change"
    date: dt.date | None = None
    dayOfWeek: int = Field(default=0, ge=0, le=6)
    at: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    timezone: str = Field(min_length=1, max_length=80)

    @model_validator(mode="after")
    def check_source(self):
        if self.frequency == "change":
            if bool(self.watchPath) == bool(self.connectorId):
                raise ValueError("请选择一个监控文件或数据源")
            if self.connectorId and self.watchEvent != "change":
                raise ValueError("数据源仅支持内容变化")
            if self.watchPath:
                path = PurePosixPath(self.watchPath)
                if not path.parts or path.is_absolute() or any(t.startswith(".") for t in path.parts):
                    raise ValueError("请输入工作区内的非隐藏文件路径")
        return self


def now_ms():
    return time.time_ns() // 1_000_000


def next_at(spec, after):
    try:
        zone = ZoneInfo(spec.timezone)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise HTTPException(422, "时区无效，请选择有效的时区")
    if spec.frequency == "change":
        return after + spec.intervalMinutes * 60_000
    today = dt.datetime.fromtimestamp(after / 1000, zone).date()
    clock = dt.time.fromisoformat(spec.at + ":00")
    for offset in range(15):
        date = today + dt.timedelta(days=offset)
        if spec.frequency == "once":
            if offset or not spec.date:
                break
            date = spec.date
        if spec.frequency == "weekly" and date.weekday() != spec.dayOfWeek:
            continue
        if spec.frequency == "weekdays" and date.weekday() >= 5:
            continue
        # Use the first occurrence of a repeated hour. Skip nonexistent wall times.
        local = dt.datetime.combine(date, clock, zone)
        stamp = int(local.timestamp()) * 1000
        if stamp > after and dt.datetime.fromtimestamp(stamp / 1000, zone) == local:
            return stamp
    raise HTTPException(422, "请选择该时区内有效的未来时间")


async def owner(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    ident = await resolve_identity(request)
    if not ident:
        raise HTTPException(401, "请先登录")
    return ident


_QUERY = """SELECT s.*, j.summary, c.repo AS connector_name, json_extract(c.dataset,'$.kind') AS kind,
            (j.run IS NOT NULL AND j.finished IS NULL) AS busy
            FROM schedules s LEFT JOIN jobs j
            ON j.uid=s.uid AND j.thread=s.last_thread AND j.run=s.last_run
            LEFT JOIN connectors c ON c.uid=s.uid AND c.id=json_extract(s.spec,'$.connectorId') """


def describe(row):
    last = json.loads(row["summary"]) if row["summary"] else {}
    watch = json.loads(row["watch_state"] or "{}")
    return dict(checkedAt=watch.get("at"), watchError=watch.get("error"), baseline=bool(watch.get("digest")),
                id=row["id"], spec=json.loads(row["spec"]), enabled=bool(row["enabled"]),
                repository=None if row["kind"] else row["connector_name"],
                connectorName=row["connector_name"], connectorKind=row["kind"] or "github",
                nextAt=row["next_at"] if row["enabled"] else None,
                pending=bool(row["requested"]), busy=bool(row["busy"]),
                lastStatus=last.get("status"), lastAt=last.get("startedAt"))


def owned(db, uid, key):
    db.row_factory = sqlite3.Row
    row = db.execute(_QUERY + "WHERE s.id=? AND s.uid=?", (key, uid)).fetchone()
    if not row:
        raise HTTPException(404, "定时任务不存在")
    return row


@router.get("")
def listing(user=Depends(owner)):
    with task_store.connection() as db:
        db.row_factory = sqlite3.Row
        return [describe(r) for r in db.execute(_QUERY + "WHERE s.uid=? ORDER BY s.rowid DESC", (user[0],))]


def persist(spec, user, key=None):
    uid, name, _ = user
    if spec.projectId is not None:
        try:
            projects.get(uid, spec.projectId)
        except projects.MissingProject:
            raise HTTPException(404, "项目不存在")
    watch = None
    if spec.frequency == "change":
        try:
            digest = file_digest(spec.projectId or uid, spec.watchPath) if spec.watchPath else None
        except (ValueError, OSError):
            raise HTTPException(422, "监控路径必须是工作区内不超过 16 MiB 的普通文件，也可指定尚未创建的文件")
        watch = json.dumps(dict(version=uuid4().hex, digest=digest, at=now_ms() if digest else None))
    encoded = spec.model_dump_json(exclude={"watchPath", "watchEvent", "intervalMinutes", "budget"}
                                   if not watch and not spec.budget else set())
    with task_store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        if spec.connectorId:
            connectors.require(db, uid, spec.connectorId, spec.projectId)
        due = next_at(spec, now_ms())
        if key is None:
            key = uuid4().hex
            db.execute("INSERT INTO schedules(id,uid,owner,spec,next_at) VALUES(?,?,?,?,?)",
                       (key, uid, name, encoded, due))
        else:
            row = owned(db, uid, key)
            if row["requested"]:
                raise HTTPException(409, "正在提交任务，请稍后编辑")
            db.execute("UPDATE schedules SET spec=?,next_at=? WHERE id=?", (encoded, due, key))
        db.execute("UPDATE schedules SET watch_state=? WHERE id=?", (watch, key))
        if spec.frequency == "change" and spec.connectorId:
            db.execute("UPDATE schedules SET next_at=? WHERE id=?", (now_ms(), key))
        return describe(owned(db, uid, key))


@router.post("")
def create(spec: Schedule, user=Depends(owner)):
    return persist(spec, user)


@router.put("/{key}")
def edit(key: str, spec: Schedule, user=Depends(owner)):
    return persist(spec, user, key)


@router.delete("/{key}")
def remove(key: str, user=Depends(owner)):
    with task_store.connection() as db:
        if not db.execute("DELETE FROM schedules WHERE id=? AND uid=?", (key, user[0])).rowcount:
            raise HTTPException(404, "定时任务不存在")
        return {"deleted": True}


@router.post("/{key}/{action}")
def control(key: str, action: Literal["pause", "resume", "run"], user=Depends(owner)):
    with task_store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        row = owned(db, user[0], key)
        spec = Schedule.model_validate_json(row["spec"])
        if action != "pause" and spec.connectorId:
            connectors.require(db, user[0], spec.connectorId, spec.projectId)
        if action == "run":
            if spec.frequency == "change" and not row["enabled"]:
                raise HTTPException(409, "请先恢复监控")
            if row["busy"] or row["requested"]:
                raise HTTPException(409, "上次任务尚未结束")
            db.execute("UPDATE schedules SET requested=1 WHERE id=?", (key,))
        elif action == "pause":
            db.execute("UPDATE schedules SET enabled=0,requested=0 WHERE id=?", (key,))
        elif not row["enabled"]:
            due = next_at(Schedule.model_validate_json(row["spec"]), now_ms())
            db.execute("UPDATE schedules SET enabled=1,next_at=? WHERE id=?", (due, key))
        return describe(owned(db, user[0], key))


def claim_due():
    """Advance the cursor and journal the new job in the same transaction."""
    queued = []
    with task_store.connection() as db:
        db.row_factory = sqlite3.Row
        now = now_ms()
        due = "(s.requested=1 OR (s.enabled=1 AND s.next_at<=?))"
        db.execute("BEGIN IMMEDIATE")
        rows = db.execute(_QUERY + f"WHERE s.watch_state IS NULL AND {due} AND NOT busy ORDER BY s.next_at LIMIT 32", (now,)).fetchall()
        for row in rows:
            spec = Schedule.model_validate_json(row["spec"])
            following = row["next_at"]
            if row["enabled"] and following is not None and following <= now:
                following = None if spec.frequency == "once" else next_at(spec, now)
            queued.append(queue_job(db, row, spec, now, following))
    return queued


def queue_job(db, row, spec, now, following, trigger=None):
    thread = (spec.projectId + "-" if spec.projectId else "") + uuid4().hex
    run = uuid4().hex
    label = trigger or ("手动触发" if row["requested"] else "定时触发")
    summary = dict(threadId=thread, runId=run, title=spec.name, status="queued", step="",
                   startedAt=now, endedAt=None, timeline=[dict(at=now, label=label)], scheduleId=row["id"])
    if trigger:
        summary.update(trigger=trigger, watchPath=spec.watchPath)
    if spec.connectorId:
        summary["connectorId"] = spec.connectorId
    body = dict(messages=[dict(id=uuid4().hex, role="user", content=spec.prompt)], autoApprove=False)
    if spec.budget:
        body["budget"] = spec.budget.model_dump(exclude_none=True)
    request = dict(name=row["owner"], body=body)
    task_store.insert_job(db, row["uid"], summary, request)
    db.execute("UPDATE schedules SET next_at=?,requested=0,last_thread=?,last_run=? WHERE id=?",
               (following, thread, run, row["id"]))
    return row["uid"], summary, request


def file_digest(workspace, path):
    # Walk by directory descriptor so even a concurrent symlink replacement
    # cannot redirect the poller. Do not block on pipes or device files.
    names = PurePosixPath(path).parts
    try:
        fd = os.open(files.workspace_root(workspace), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for name in names[:-1]:
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            leaf = os.open(names[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        finally:
            os.close(fd)
        with os.fdopen(leaf, "rb") as stream:
            info = os.fstat(leaf)
            if not stat.S_ISREG(info.st_mode) or info.st_size > 16 * 1024 * 1024:
                raise ValueError("仅支持最大 16 MiB 的普通文件")
            raw = stream.read(info.st_size + 1)
            if len(raw) != info.st_size or info.st_mtime_ns != os.fstat(leaf).st_mtime_ns:
                raise ValueError("文件正在写入")
        return hashlib.sha256(raw).hexdigest()
    except FileNotFoundError:
        return "missing"


def due_changes():
    with task_store.connection() as db:
        db.row_factory = sqlite3.Row
        return db.execute(_QUERY + """WHERE s.watch_state IS NOT NULL AND s.enabled AND NOT busy
                          AND (s.requested OR s.next_at<=?) ORDER BY s.requested DESC,s.next_at LIMIT 8""",
                          (now_ms(),)).fetchall()


def record_change(row, spec, digest, error):
    # Probes run outside the transaction. Never publish stale results after a
    # concurrent edit, pause, deletion, revocation, or another successful poll.
    with task_store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        now = now_ms()
        state = json.loads(row["watch_state"])
        old = state["digest"]
        state.update(at=now, digest=digest if not error else old, error=error, version=uuid4().hex)
        following = next_at(spec, now)
        matched = db.execute("""UPDATE schedules SET watch_state=?,next_at=?,requested=0
                 WHERE id=? AND uid=? AND enabled AND watch_state=? AND next_at=?""",
                 (json.dumps(state), following, row["id"], row["uid"], row["watch_state"], row["next_at"]))
        if not matched.rowcount or error or not old or old == digest:
            return
        event = "created" if old == "missing" else "deleted" if digest == "missing" else "modified"
        if spec.watchEvent not in ("change", event):
            return
        label = {"created": "文件出现", "deleted": "文件删除", "modified": "内容更新"}[event]
        return queue_job(db, row, spec, now, following, label)


async def claim_changes():
    async def probe(row):
        spec = Schedule.model_validate_json(row["spec"])
        digest = error = None
        try:
            if spec.projectId:
                await asyncio.to_thread(projects.get, row["uid"], spec.projectId)
            if spec.connectorId:
                snapshot = await connectors.read(row["uid"], spec.connectorId, spec.projectId)
                digest = snapshot.get("digest")
                if not digest:
                    # Ignore observation timestamps, including the sliding window start.
                    data = {k: v for k, v in snapshot.items() if k not in ("fetchedAt", "since")}
                    digest = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
            else:
                digest = await asyncio.to_thread(file_digest, spec.projectId or row["uid"], spec.watchPath)
        except (OSError, ValueError, connectors.SourceError, projects.MissingProject):
            error = "检查失败，请核对文件、项目或连接状态。下次将自动重试。"
        return await asyncio.to_thread(record_change, row, spec, digest, error)

    jobs = []
    for result in await asyncio.gather(*(probe(r) for r in await asyncio.to_thread(due_changes)),
                                       return_exceptions=True):
        if isinstance(result, BaseException):
            logging.error("监控检查失败", exc_info=result)
        elif result:
            jobs.append(result)
    return jobs
