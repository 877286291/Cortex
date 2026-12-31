"""Owner-checked private project workspaces with server-issued thread IDs."""
from __future__ import annotations

import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from . import config


class AgentSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: str = Field(default="", max_length=1200)
    language: Literal["", "中文", "English"] = ""
    model: str = Field(default="", max_length=160)
    thinking: Literal["", "auto", "off", "low", "medium", "xhigh"] = ""
    access: Literal["standard", "review", "files", "readonly"] = "standard"
    skills: bool = True
    skillGrants: dict[Annotated[str, Field(pattern=r"^(builtin|custom|installed):[一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63}$")],
                      Literal["inherit", "review"]] | None = Field(default=None, max_length=300)


def _settings(db, key):
    row = db.execute("SELECT settings FROM project_settings WHERE project=?", (key,)).fetchone()
    settings = AgentSettings.model_validate_json(row[0]) if row else AgentSettings()
    if settings.model and settings.model not in config.MODEL_CHOICES and not db.execute(
        "SELECT 1 FROM custom_models m JOIN projects p ON p.owner=m.uid WHERE p.id=? AND m.id=?",
        (key, settings.model),
    ).fetchone():
        settings.model = ""
    return settings.model_dump(exclude_none=True)


def apply_settings(body, settings):
    options = dict(body)
    if settings.get("model"):
        options["model"] = settings["model"]
    if mode := settings.get("thinking"):
        options["enableThinking"] = mode != "off"
        options["thinkingEffort"] = None if mode == "off" else mode
    if settings.get("access", "standard") != "standard":
        options["autoApprove"] = False
    return options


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
            CREATE TABLE IF NOT EXISTS custom_models(
              id TEXT PRIMARY KEY, uid TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL,
              endpoint TEXT NOT NULL, secret BLOB, UNIQUE(uid,name));
            CREATE TABLE IF NOT EXISTS custom_model_options(
              id TEXT PRIMARY KEY, options TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS projects(
              id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
              notes TEXT NOT NULL, archived INTEGER DEFAULT 0, updatedAt INTEGER);
            CREATE TABLE IF NOT EXISTS project_threads(
              id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, updatedAt INTEGER);
            CREATE TABLE IF NOT EXISTS project_settings(project TEXT PRIMARY KEY, settings TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS project_sync(
              project TEXT, path TEXT, model TEXT, PRIMARY KEY(project,path));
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
    return dict(settings=_settings(db, row["id"]), id=row["id"], name=row["name"], notes=row["notes"], archived=bool(row["archived"]),
                updatedAt=row["updatedAt"], threads=[dict(t) for t in threads])


def list_projects(uid):
    with _db() as db:
        return [_details(db, row) for row in db.execute(
            "SELECT * FROM projects WHERE owner=? ORDER BY updatedAt DESC", (uid,))]


def get(uid, key):
    with _db() as db:
        return _details(db, _owned(db, uid, key))


def save(uid, name, notes, archived=False, key=None, settings=None):
    with _db() as db:
        if key is None:
            key = "proj-" + uuid.uuid4().hex
            db.execute("INSERT INTO projects VALUES(?,?,?,?,?,?)", (key, uid, name, notes, archived, _now()))
        else:
            _owned(db, uid, key)
            db.execute("UPDATE projects SET name=?,notes=?,archived=?,updatedAt=? WHERE id=? AND owner=?",
                       (name, notes, archived, _now(), key, uid))
        if settings is not None:
            db.execute("INSERT OR REPLACE INTO project_settings VALUES(?,?)", (key, settings.model_dump_json()))
        return _details(db, _owned(db, uid, key))


def new_thread(uid, key, *, scheduled_id=None):
    with _db() as db:
        _owned(db, uid, key)
        tid = scheduled_id or key + "-" + uuid.uuid4().hex
        db.execute("INSERT OR IGNORE INTO project_threads VALUES(?,?,?,?)", (tid, key, "新对话", _now()))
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
        return dict(row, settings=_settings(db, row["id"]))


def forget(uid, thread):
    with _db() as db:
        db.execute("""DELETE FROM project_threads WHERE project IN (SELECT id FROM projects WHERE owner=?)
                      AND id=?""", (uid, thread))
