"""todo / userMemory / conversation_search tools."""
from __future__ import annotations

from langchain_core.tools import tool

from .. import identity, stores


def _uid():
    uid = identity.user_id()
    if not uid:
        raise ValueError("no user identified for this request")
    return uid


@tool
async def todo(action: str, steps: list[str] | None = None, step: str | None = None,
               index: int | None = None, status: str | None = None, text: str | None = None) -> dict:
    """Manage a structured TODO checklist for complex, multi-step tasks, saved in the user's
    workspace TODO.md. Actions: create, add, update, remove, list. index is 1-based.

    Args:
        action: create, add, update, remove, or list.
        steps: For create: full step list (1-20).
        step: For add: one new step.
        index: For update/remove: 1-based step index.
        status: Step status: pending, in_progress, or done.
        text: For update: new wording of the step.
    """
    uid = _uid()
    if action == "create":
        todos = stores.create_todos(uid, steps or [])
        if todos:
            todos[0]["status"] = "in_progress"
            stores.write_todos(uid, todos)
        message = f"Created {len(todos)} TODO steps (step 1 in progress)."
    elif action == "add":
        todos = stores.add_todo(uid, step or "")
        message = f"Appended 1 step, {len(todos)} total."
    elif action == "update":
        if not index:
            raise ValueError("update needs index (1-based)")
        todos = stores.update_todo(uid, index, text=text, status=status)
        t = todos[index - 1]
        message = (f"Step {index} done, {sum(1 for x in todos if x['status'] != 'done')} remaining."
                   if t["status"] == "done" else f"Step {index} set to {t['status']}.")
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
async def userMemory(action: str, key: str | None = None, value: str | None = None,
                     replace: bool = True) -> dict:
    """Manage the user's long-term profile, saved in their workspace USER.md file (persists
    across conversations). Use save for durable personal facts, list to review, delete to drop.
    Suggested keys: location, language, name, timezone, occupation, preference.

    Args:
        action: save, list, or delete.
        key: Fact key for save/delete (e.g. 位置, 语言, 称呼).
        value: Fact value for save.
        replace: Overwrite an existing key (default true).
    """
    uid = _uid()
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
    r = stores.delete_fact(uid, key)
    p = stores.read_profile(uid)
    return {"action": action, "ok": r["changed"], "path": p["path"],
            "message": f"Deleted {key}." if r["changed"] else f"{key} not stored.",
            "facts": p["facts"]}


@tool
async def conversation_search(query: str, limit: int = 20, threads: list[str] | None = None) -> dict:
    """Search the user's OWN past conversations to recall something discussed before.
    Returns matching past messages with timestamps. NOT for general knowledge (use webSearch).

    Args:
        query: Keywords to search for.
        limit: Max results (default 20, max 50).
        threads: Optional threadIds to restrict the search to.
    """
    return stores.search_conversation(_uid(), query, limit=limit, threads=threads)
