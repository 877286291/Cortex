"""Owner-checked private project workspaces with server-issued thread IDs."""
from __future__ import annotations

import re
import sqlite3
import time
import uuid
from contextlib import contextmanager

from . import config


class MissingProject(Exception):
    pass


def valid_key(key: str) -> bool:
    # Longer than any allowed login, so a project can never alias a user's home.
    return re.fullmatch(r"proj-[a-f0-9]{32}", key) is not None


def workspace_owner(key: str) -> str:
    """Resolve storage accounting independently of the acting request."""
    if not valid_key(key):
        return key
    with _db() as db:
        row = db.execute("SELECT owner FROM projects WHERE id=?", (key,)).fetchone()
    if not row:
        raise MissingProject()
    return row["owner"]


@contextmanager
def _db():
    config.PROJECT_DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(config.PROJECT_DB)
    db.row_factory = sqlite3.Row
    try:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS projects(
              id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
              notes TEXT NOT NULL, archived INTEGER DEFAULT 0, updatedAt INTEGER);
            CREATE TABLE IF NOT EXISTS project_threads(
              id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, updatedAt INTEGER);
            CREATE TABLE IF NOT EXISTS project_docs(
              project TEXT, path TEXT, stamp TEXT, model TEXT, chunks TEXT, count INTEGER,
              PRIMARY KEY(project,path));
            CREATE INDEX IF NOT EXISTS project_owner ON projects(owner,updatedAt);
            CREATE INDEX IF NOT EXISTS project_chats ON project_threads(project,updatedAt);
        """)
        with db:
            yield db
    finally:
        db.close()


def _now():
    return int(time.time() * 1000)


def _owned(db, uid, key):
    if valid_key(key):
        row = db.execute("SELECT * FROM projects WHERE id=? AND owner=?", (key, uid)).fetchone()
        if row:
            return row
    raise MissingProject()


def _details(db, row):
    threads = db.execute("SELECT id,title,updatedAt FROM project_threads WHERE project=? ORDER BY updatedAt DESC",
                         (row["id"],))
    return dict(id=row["id"], name=row["name"], notes=row["notes"], archived=bool(row["archived"]),
                updatedAt=row["updatedAt"], threads=[dict(t) for t in threads])


def list_projects(uid):
    with _db() as db:
        return [_details(db, row) for row in db.execute(
            "SELECT * FROM projects WHERE owner=? ORDER BY updatedAt DESC", (uid,))]


def get(uid, key):
    with _db() as db:
        return _details(db, _owned(db, uid, key))


def save(uid, name, notes, archived=False, key=None):
    with _db() as db:
        if key is None:
            key = "proj-" + uuid.uuid4().hex
            db.execute("INSERT INTO projects VALUES(?,?,?,?,?,?)", (key, uid, name, notes, archived, _now()))
        else:
            _owned(db, uid, key)
            db.execute("UPDATE projects SET name=?,notes=?,archived=?,updatedAt=? WHERE id=? AND owner=?",
                       (name, notes, archived, _now(), key, uid))
        return _details(db, _owned(db, uid, key))


def new_thread(uid, key):
    with _db() as db:
        _owned(db, uid, key)
        tid = key + "-" + uuid.uuid4().hex
        db.execute("INSERT INTO project_threads VALUES(?,?,?,?)", (tid, key, "新对话", _now()))
        db.execute("UPDATE projects SET updatedAt=? WHERE id=?", (_now(), key))
        return tid


def for_thread(uid, thread, title=None):
    if not isinstance(thread, str) or not thread.startswith("proj-"):
        return None
    with _db() as db:
        row = db.execute("""SELECT p.* FROM projects p JOIN project_threads t ON t.project=p.id
                            WHERE t.id=? AND p.owner=?""", (thread, uid)).fetchone()
        if not row:
            raise MissingProject()
        if title:
            db.execute("""UPDATE project_threads SET updatedAt=?,
                          title=CASE WHEN title='新对话' THEN ? ELSE title END WHERE id=?""",
                       (_now(), title.strip()[:60], thread))
            db.execute("UPDATE projects SET updatedAt=? WHERE id=?", (_now(), row["id"]))
        return dict(row)


def forget(uid, thread):
    with _db() as db:
        db.execute("""DELETE FROM project_threads WHERE project IN (SELECT id FROM projects WHERE owner=?)
                      AND id=?""", (uid, thread))
