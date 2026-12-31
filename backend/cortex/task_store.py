"""SQLite journal for the single Cortex worker. Keep only queued jobs and bounded read-only checkpoints resumable."""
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
            CREATE TABLE IF NOT EXISTS connectors(
                id TEXT PRIMARY KEY, uid TEXT NOT NULL, project TEXT, repo TEXT NOT NULL, secret BLOB);
            CREATE INDEX IF NOT EXISTS connector_owner ON connectors(uid);
            CREATE TABLE IF NOT EXISTS schedules(
                id TEXT PRIMARY KEY, uid TEXT NOT NULL, owner TEXT NOT NULL, spec TEXT NOT NULL,
                enabled INTEGER DEFAULT 1, next_at INTEGER, last_thread TEXT, last_run TEXT,
                requested INTEGER DEFAULT 0);
            CREATE INDEX IF NOT EXISTS schedule_owner ON schedules(uid);
            CREATE INDEX IF NOT EXISTS schedule_due ON schedules(enabled,next_at);
            CREATE TABLE IF NOT EXISTS jobs(
                uid TEXT, thread TEXT, run TEXT, submitted INTEGER, summary TEXT,
                request TEXT, finished INTEGER, unread INTEGER DEFAULT 0,
                PRIMARY KEY(uid,thread,run));
            CREATE TABLE IF NOT EXISTS experience(
                uid TEXT, workspace TEXT, topic TEXT, method TEXT, hits INTEGER, updated INTEGER,
                PRIMARY KEY(uid,workspace,topic,method));
            CREATE TABLE IF NOT EXISTS retry_prompts(
                uid TEXT, thread TEXT, run TEXT, prompt TEXT, PRIMARY KEY(uid,thread,run));
            CREATE INDEX IF NOT EXISTS by_owner ON jobs(uid,submitted DESC);
        """)
        if "dataset" not in {row[1] for row in db.execute("PRAGMA table_info(connectors)")}:
            db.execute("ALTER TABLE connectors ADD COLUMN dataset TEXT")
        if "watch_state" not in {row[1] for row in db.execute("PRAGMA table_info(schedules)")}:
            db.execute("ALTER TABLE schedules ADD COLUMN watch_state TEXT")
        queued = []
        for uid, thread, run, summary, request in db.execute(
                "SELECT uid,thread,run,summary,request FROM jobs WHERE finished IS NULL ORDER BY submitted").fetchall():
            data = json.loads(summary)
            saved = json.loads(request) if request else {}
            if saved.get("progress") and saved.get("restarts", 0) >= 2:
                request, saved = None, {}
            if saved.get("progress") and data["status"] in ("running", "queued", "paused", "pausing"):
                data["status"] = "paused" if data["status"] in ("paused", "pausing") else "queued"
                saved["body"]["autoApprove"] = False
                queued.append((uid, data, saved))
                continue
            if request and data["status"] in ("queued", "paused"):
                queued.append((uid, data, saved))
                continue
            # An in-flight tool may have committed its effects before a crash.
            ended = int(time.time() * 1000)
            data.update(status="interrupted", endedAt=ended)
            db.execute("UPDATE jobs SET summary=?,finished=?,unread=1,request=NULL WHERE uid=? AND thread=? AND run=?",
                       (json.dumps(data), ended, uid, thread, run))
        return queued


def enqueue(uid, summary, request):
    with connection() as db:
        insert_job(db, uid, summary, request)


def insert_job(db, uid, summary, request):
    db.execute("INSERT INTO jobs(uid,thread,run,submitted,summary,request) VALUES(?,?,?,?,?,?)",
               (uid, summary["threadId"], summary["runId"], summary["startedAt"],
                json.dumps(summary), json.dumps(request)))
    messages = request.get("body", {}).get("messages") or []
    prompt = next((m.get("content") for m in reversed(messages) if m.get("role") == "user"), None)
    if not summary.get("connectorId") and isinstance(prompt, str) and prompt.strip():
        db.execute("INSERT INTO retry_prompts VALUES(?,?,?,?)",
                   (uid, summary["threadId"], summary["runId"], prompt))


def retry_prompt(uid, thread, run):
    with connection() as db:
        row = db.execute("""SELECT prompt FROM retry_prompts JOIN jobs USING(uid,thread,run)
                            WHERE uid=? AND thread=? AND run=? AND finished IS NOT NULL""",
                         (uid, thread, run)).fetchone()
        return row[0] if row else None


def save_queued(uid, summary):
    """Do not discard an undispatched request when pausing or resuming it."""
    with connection() as db:
        result = db.execute("""UPDATE jobs SET summary=? WHERE uid=? AND thread=? AND run=?
                               AND finished IS NULL AND request IS NOT NULL""",
                            (json.dumps(summary), uid, summary["threadId"], summary["runId"]))
        if not result.rowcount:
            raise RuntimeError("任务已开始执行")


INCOMPLETE = frozenset({"partial", "needs_input", "unverified"})
FINISHED = INCOMPLETE | {"completed"}


def save(uid, summary, checkpoint=None):
    with connection() as db:
        finished = summary["endedAt"]
        unread = int(summary["status"] in FINISHED | {"failed", "interrupted"})
        request = json.dumps(checkpoint, ensure_ascii=False) if checkpoint and not finished else None
        cursor = db.execute("""UPDATE jobs SET summary=?,request=?,finished=?,unread=?
                             WHERE uid=? AND thread=? AND run=? AND finished IS NULL""",
                            (json.dumps(summary), request, finished, unread, uid, summary["threadId"], summary["runId"]))
        if cursor.rowcount != 1:
            raise RuntimeError("任务已失效")
        if finished and summary["status"] == "completed":
            db.execute("DELETE FROM retry_prompts WHERE uid=? AND thread=? AND run=?",
                       (uid, summary["threadId"], summary["runId"]))


def history(uid, unread=False):
    with connection() as db:
        sql = """SELECT summary, prompt IS NOT NULL FROM jobs
                 LEFT JOIN retry_prompts USING(uid,thread,run)
                 WHERE uid=? AND finished IS NOT NULL"""
        sql += " AND unread=1 ORDER BY finished DESC LIMIT 20" if unread else " ORDER BY finished DESC LIMIT 500"
        results = []
        for summary, available in db.execute(sql, (uid,)):
            item = json.loads(summary)
            if available and item["status"] in INCOMPLETE | {"failed", "interrupted", "cancelled"}:
                item["canRetry"] = True
            results.append(item)
        return results


def acknowledge(uid, thread, run):
    with connection() as db:
        db.execute("UPDATE jobs SET unread=0 WHERE uid=? AND thread=? AND run=?", (uid, thread, run))


def delete(uid, thread):
    with connection() as db:
        if thread is None:
            db.execute("DELETE FROM retry_prompts WHERE uid=? AND thread NOT GLOB 'proj-*'", (uid,))
            db.execute("DELETE FROM jobs WHERE uid=? AND thread NOT GLOB 'proj-*'", (uid,))
        else:
            db.execute("DELETE FROM retry_prompts WHERE uid=? AND thread=?", (uid, thread))
            db.execute("DELETE FROM jobs WHERE uid=? AND thread=?", (uid, thread))
