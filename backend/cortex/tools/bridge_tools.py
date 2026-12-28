"""Bridge tools that render rich cards in the chat: show_widget / present_files / askUserQuestion."""
from __future__ import annotations

import asyncio
import re
import sqlite3
from typing import Annotated

from langchain_core.tools import InjectedToolCallId, tool
from pydantic import BaseModel, Field, StringConstraints

from .. import approval, artifacts, files, identity

MAX_HTML = 40_000
_LINK_RE = re.compile(r"^https?://", re.I)


@tool
async def show_widget(title: str, html: str, note: str | None = None) -> dict:
    """Render self-contained HTML or inline SVG in chat (max 40000 chars). Optional one-line note."""
    trimmed = html[:MAX_HTML]
    out = {"kind": "widget", "status": f"已在对话中渲染可视化「{title}」。继续你的文字回答。",
           "title": title, "html": trimmed}
    if note:
        out["note"] = note
    return out


class DeliveryItem(BaseModel):
    target: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    label: str | None = None
    description: str | None = None


@tool
async def present_files(items: Annotated[list[DeliveryItem], Field(min_length=1, max_length=12)]) -> dict:
    """Show 1-12 deliverables together. Each target is a workspace-relative file path or http(s) URL."""
    out = []
    for it in items:
        target = it.target
        label = (it.label or "").strip()
        desc = (it.description or "").strip() or None
        kind = "link" if _LINK_RE.match(target) else "file"
        item = {"target": target, "label": label, "kind": kind}
        if desc:
            item["description"] = desc
        if kind == "file":
            row = None
            try:
                row = await asyncio.to_thread(artifacts.capture_with_id, identity.workspace_id(), target, "present")
            except (OSError, artifacts.ArchiveError, sqlite3.Error) as exc:
                item["archiveError"] = str(exc) if isinstance(exc, artifacts.ArchiveError) else "无法归档此文件"
            metadata = files.delivery_metadata(target, row)
            item["target"] = metadata.pop("path")
            item.update(metadata)
        out.append(item)
    return {"kind": "present_files", "status": f"已展示 {len(out)} 个文件/链接卡片给用户。", "items": out}


NonBlank = Annotated[str, Field(pattern=r"\S")]


@tool
async def askUserQuestion(
    question: NonBlank,
    options: Annotated[list[NonBlank], Field(min_length=2, max_length=6)],
    allow_multiple: bool = False,
    tool_call_id: Annotated[str, InjectedToolCallId] = "",
) -> dict:
    """Wait for a user-only decision. Give 2-6 short options, allow_multiple for checkboxes.
    Returns answered, selected and custom text. A skipped question grants no approval.
    """
    uid = identity.user_id()
    tid = identity.thread_id()
    answer = await approval.wait_answer(uid, tid, tool_call_id)
    if answer is None:
        return {"answered": False,
                "message": "No answer. Continue only where safe and state any assumptions."}
    return {
        "answered": True,
        "selected": [str(x) for x in (answer.get("selected") or [])],
        "custom": str(answer["custom"]).strip() if answer.get("custom") else None,
    }
