"""todo / userMemory / conversation_search tools."""
from __future__ import annotations

import asyncio
import threading
from typing import Annotated, Literal

from langchain_core.tools import tool
from pydantic import BaseModel, Field

from .. import identity, stores


def _uid():
    uid = identity.workspace_id()
    if not uid:
        raise ValueError("no user identified for this request")
    return uid


TodoStatus = Literal["pending", "in_progress", "done"]


class TodoUpdate(BaseModel):
    index: int = Field(ge=1)
    status: TodoStatus | None = None
    text: str | None = None


_todo_locks = [threading.Lock() for _ in range(64)]


@tool
async def todo(action: Literal["create", "add", "update", "remove", "list"],
               steps: list[str] | None = None, step: str | None = None,
               index: int | None = None, status: TodoStatus | None = None,
               text: str | None = None,
               updates: Annotated[list[TodoUpdate], Field(min_length=1, max_length=20)] | None = None) -> dict:
    """TODO.md. create replaces 1–20 steps (first in_progress, rest pending). Batch all changes
    in updates on create/update. add takes step, remove takes index. Indices start at 1.
    """
    if updates is not None and action not in ("create", "update"):
        raise ValueError("updates only applies to create or update")
    if (action == "create" or updates is not None) and any(v is not None for v in (index, text, status)):
        raise ValueError("use updates alone for batch changes")
    changes = [u.model_dump() for u in updates or []]
    if action == "update" and not changes:
        if not index:
            raise ValueError("update needs index (1-based) or updates")
        changes = [{"index": index, "text": text, "status": status}]
    uid = _uid()

    def apply():
        # ToolNode can run parallel calls on different worker threads.
        with _todo_locks[hash(uid) % len(_todo_locks)]:
            return _todo_sync(uid, action, steps, step, index, changes)

    return await asyncio.to_thread(apply)


def _todo_sync(uid: str, action: str, steps: list[str] | None, step: str | None,
               index: int | None, changes: list[dict]) -> dict:
    if action == "create":
        todos = stores.create_todos(uid, steps or [], updates=changes)
        message = f"Created {len(todos)} TODO steps."
    elif action == "add":
        todos = stores.add_todo(uid, step or "")
        message = f"Appended 1 step, {len(todos)} total."
    elif action == "update":
        todos = stores.update_todos(uid, changes)
        message = f"Updated {len(changes)} TODO steps."
    elif action == "remove":
        if not index:
            raise ValueError("remove needs index (1-based)")
        todos = stores.remove_todo(uid, index)
        message = f"Removed 1 step, {len(todos)} total."
    elif action == "list":
        todos = stores.read_todos(uid)
        message = f"{len(todos)} steps total." if todos else "No TODO."
    else:
        raise ValueError(f"unknown action {action}")
    remaining = sum(1 for t in todos if t["status"] != "done")
    return {"action": action, "ok": True, "message": message, "todos": todos, "remaining": remaining}


@tool
async def userMemory(action: Literal["save", "list", "delete"], key: str | None = None,
                     value: str | None = None, replace: bool = True) -> dict:
    """Use only for explicit memory requests. Ordinary facts are remembered automatically.
    save needs key and value (replace=false preserves an existing fact), delete needs key,
    and list returns all facts in USER.md.
    """
    # USER.md is a workspace file — off the event loop.
    return await asyncio.to_thread(
        _memory_sync, _uid(), action, key, value, replace)


def _memory_sync(uid: str, action: str, key: str | None, value: str | None,
                 replace: bool) -> dict:
    if action == "list":
        p = stores.read_profile(uid)
        return {"action": action, "ok": True, "path": p["path"],
                "message": f"Remembering {len(p['facts'])} facts." if p["facts"] else "No facts stored.",
                "facts": p["facts"]}
    if not (key or "").strip():
        raise ValueError("save/delete needs a key")
    if action == "save":
        r = stores.save_fact(uid, key, value or "", replace=replace)
        p = stores.read_profile(uid)
        return {"action": action, "ok": True, "path": p["path"],
                "message": f"Remembered {r['key']}={r['value']}." if r["changed"] else f"{r['key']} already stored, unchanged.",
                "facts": p["facts"]}
    if action == "delete":
        r = stores.delete_fact(uid, key)
        p = stores.read_profile(uid)
        return {"action": action, "ok": r["changed"], "path": p["path"],
                "message": f"Deleted {key}." if r["changed"] else f"{key} not stored.",
                "facts": p["facts"]}
    raise ValueError(f"unknown action {action}")


@tool
async def conversation_search(query: str, limit: int = 20, threads: list[str] | None = None) -> dict:
    """Search the user's OWN past conversations to recall something discussed before.
    Returns matching past messages with timestamps. NOT for general knowledge.

    Args:
        query: Keywords to search for.
        limit: Max results (default 20, max 50).
        threads: Optional threadIds to restrict the search to.
    """
    # searches the user's conversations.jsonl (up to 1MB tail) — off the loop.
    return await asyncio.to_thread(
        stores.search_conversation, _uid(), query, limit, threads)


@tool
async def project_search(query: str, limit: int = 5, source: str = "", context: bool = False) -> dict:
    """Search project documents. source restricts path, context adds neighbors. Cite path, location and URL."""
    from .. import knowledge
    from .reuse import reuse
    if not identity.project():
        return {"error": "仅项目会话可以检索知识库"}
    try:
        return await reuse(("project_search", query.strip(), limit, source, context),
                           lambda: asyncio.to_thread(knowledge.search, identity.workspace_id(), query, limit, source, context))
    except knowledge.KnowledgeError as exc:
        return {"error": str(exc)}
