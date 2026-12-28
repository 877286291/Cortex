"""SQLite journal for the single Cortex worker. Keep request bodies only until dispatch."""
import json
import sqlite3
import time
from contextlib import contextmanager

from . import config


@contextmanager
def connection():
    path = config.TASK_DB
    path.parent.mkdir(exist_ok=True, parents=True)
    db = sqlite3.connect(path)
    try:
        with db:
            yield db
    finally:
        db.close()


def initialize():
    with connection() as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS jobs(
                uid TEXT, thread TEXT, run TEXT, submitted INTEGER, summary TEXT,
                request TEXT, finished INTEGER, unread INTEGER DEFAULT 0,
                PRIMARY KEY(uid,thread,run));
            CREATE INDEX IF NOT EXISTS by_owner ON jobs(uid,submitted DESC);
        """)
        queued = []
        for uid, thread, run, summary, request in db.execute(
                "SELECT uid,thread,run,summary,request FROM jobs WHERE finished IS NULL ORDER BY submitted").fetchall():
            data = json.loads(summary)
            if request and data["status"] == "queued":
                queued.append((uid, data, json.loads(request)))
                continue
            # An in-flight tool may have committed its effects before a crash.
            ended = int(time.time() * 1000)
            data.update(status="interrupted", endedAt=ended)
            db.execute("UPDATE jobs SET summary=?,finished=?,unread=1,request=NULL WHERE uid=? AND thread=? AND run=?",
                       (json.dumps(data), ended, uid, thread, run))
        return queued


def enqueue(uid, summary, request):
    with connection() as db:
        db.execute("INSERT INTO jobs(uid,thread,run,submitted,summary,request) VALUES(?,?,?,?,?,?)",
                   (uid, summary["threadId"], summary["runId"], summary["startedAt"],
                    json.dumps(summary), json.dumps(request)))


def save(uid, summary):
    with connection() as db:
        finished = summary["endedAt"]
        unread = int(summary["status"] in ("completed", "failed", "interrupted"))
        cursor = db.execute("""UPDATE jobs SET summary=?,request=NULL,finished=?,unread=?
                             WHERE uid=? AND thread=? AND run=? AND finished IS NULL""",
                            (json.dumps(summary), finished, unread, uid, summary["threadId"], summary["runId"]))
        if cursor.rowcount != 1:
            raise RuntimeError("任务已失效")


def history(uid, unread=False):
    with connection() as db:
        sql = "SELECT summary FROM jobs WHERE uid=? AND finished IS NOT NULL"
        sql += " AND unread=1 ORDER BY finished DESC LIMIT 20" if unread else " ORDER BY finished DESC LIMIT 500"
        return [json.loads(row[0]) for row in db.execute(sql, (uid,))]


def acknowledge(uid, thread, run):
    with connection() as db:
        db.execute("UPDATE jobs SET unread=0 WHERE uid=? AND thread=? AND run=?", (uid, thread, run))


def delete(uid, thread):
    with connection() as db:
        if thread is None:
            db.execute("DELETE FROM jobs WHERE uid=? AND thread NOT GLOB 'proj-*'", (uid,))
        else:
            db.execute("DELETE FROM jobs WHERE uid=? AND thread=?", (uid, thread))
