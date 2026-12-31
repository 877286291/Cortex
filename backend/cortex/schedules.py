"""Owner-scoped wall-clock schedules backed by the task journal."""
import datetime as dt
import json
import sqlite3
import time
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from . import connectors, projects, task_store
from .acting import resolve_identity

router = APIRouter(prefix="/agent/schedules")


class Schedule(BaseModel, extra="forbid", str_strip_whitespace=True):
    name: str = Field(min_length=1, max_length=80)
    prompt: str = Field(min_length=1, max_length=16000)
    projectId: str | None = None
    connectorId: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    frequency: Literal["once", "daily", "weekdays", "weekly"]
    date: dt.date | None = None
    dayOfWeek: int = Field(default=0, ge=0, le=6)
    at: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    timezone: str = Field(min_length=1, max_length=80)


def now_ms():
    return time.time_ns() // 1_000_000


def next_at(spec, after):
    try:
        zone = ZoneInfo(spec.timezone)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise HTTPException(422, "时区无效，请选择有效的时区")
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
    return dict(id=row["id"], spec=json.loads(row["spec"]), enabled=bool(row["enabled"]),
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
    with task_store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        if spec.connectorId:
            connectors.require(db, uid, spec.connectorId, spec.projectId)
        due = next_at(spec, now_ms())
        if key is None:
            key = uuid4().hex
            db.execute("INSERT INTO schedules(id,uid,owner,spec,next_at) VALUES(?,?,?,?,?)",
                       (key, uid, name, spec.model_dump_json(), due))
        else:
            row = owned(db, uid, key)
            if row["requested"]:
                raise HTTPException(409, "正在提交任务，请稍后编辑")
            db.execute("UPDATE schedules SET spec=?,next_at=? WHERE id=?", (spec.model_dump_json(), due, key))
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
            if row["busy"] or row["requested"]:
                raise HTTPException(409, "上次任务尚未结束")
            db.execute("UPDATE schedules SET requested=1 WHERE id=?", (key,))
        elif action == "pause":
            db.execute("UPDATE schedules SET enabled=0 WHERE id=?", (key,))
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
        rows = db.execute(_QUERY + f"WHERE {due} AND NOT busy ORDER BY s.next_at LIMIT 32", (now,)).fetchall()
        for row in rows:
            spec = Schedule.model_validate_json(row["spec"])
            following = row["next_at"]
            if row["enabled"] and following is not None and following <= now:
                following = None if spec.frequency == "once" else next_at(spec, now)
            thread = (spec.projectId + "-" if spec.projectId else "") + uuid4().hex
            run = uuid4().hex
            label = "手动触发" if row["requested"] else "定时触发"
            summary = dict(threadId=thread, runId=run, title=spec.name, status="queued", step="",
                           startedAt=now, endedAt=None, timeline=[dict(at=now, label=label)], scheduleId=row["id"])
            if spec.connectorId:
                summary["connectorId"] = spec.connectorId
            body = dict(messages=[dict(id=uuid4().hex, role="user", content=spec.prompt)], autoApprove=False)
            request = dict(name=row["owner"], body=body)
            task_store.insert_job(db, row["uid"], summary, request)
            db.execute("UPDATE schedules SET next_at=?,requested=0,last_thread=?,last_run=? WHERE id=?",
                       (following, thread, run, row["id"]))
            queued.append((row["uid"], summary, request))
    return queued
