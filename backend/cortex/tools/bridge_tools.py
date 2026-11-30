"""Bridge tools that render rich cards in the chat: show_widget / present_files / askUserQuestion."""
from __future__ import annotations

import re

from langchain_core.tools import tool

MAX_HTML = 40_000
_LINK_RE = re.compile(r"^https?://", re.I)


@tool
async def show_widget(title: str, html: str, note: str | None = None) -> dict:
    """Render a visual widget inline in the chat for the user: a chart, diagram, table, or
    formatted summary card built as self-contained HTML/SVG. Prefer INLINE SVG for charts and
    diagrams. Use when a picture communicates better than text.

    Args:
        title: Short title shown above the widget.
        html: Self-contained markup to render (inline SVG, styled HTML, or a simple SVG chart).
        note: Optional one-line caption.
    """
    trimmed = html[:MAX_HTML]
    out = {"kind": "widget", "status": f"已在对话中渲染可视化「{title}」。继续你的文字回答。",
           "title": title, "html": trimmed}
    if note:
        out["note"] = note
    return out


@tool
async def present_files(items: list[dict]) -> dict:
    """Show the user tappable cards for files or links they can open. Each item is either a
    workspace file (relative path) or an external http(s) URL. Use after you CREATE deliverables
    or to surface source links.

    Args:
        items: 1-12 items, each {target, label, description?}.
    """
    out = []
    for it in items:
        target = (it.get("target") or "").strip()
        label = (it.get("label") or "").strip()
        desc = (it.get("description") or "").strip() or None
        kind = "link" if _LINK_RE.match(target) else "file"
        item = {"target": target, "label": label, "kind": kind}
        if desc:
            item["description"] = desc
        out.append(item)
    return {"kind": "present_files", "status": f"已展示 {len(out)} 个文件/链接卡片给用户。", "items": out}


@tool
async def askUserQuestion(question: str, options: list[str], allow_multiple: bool = False) -> dict:
    """Ask the user a structured multiple-choice question with tappable options. Use ONLY when
    genuinely blocked on a decision that belongs to the user and the answers are a small discrete
    set. Wait for the selection before acting.

    Args:
        question: The question, written so it makes sense on its own.
        options: 2-6 discrete answer options (each a short label).
        allow_multiple: Allow picking more than one option (default false).
    """
    return {"kind": "ask",
            "status": f"已向用户展示选择题「{question}」，含 {len(options)} 个选项。等待用户选择后再继续。",
            "question": question, "options": options, "allow_multiple": allow_multiple}
