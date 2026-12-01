"""Bridge tools that render rich cards in the chat: show_widget / present_files / askUserQuestion."""
from __future__ import annotations

import re

from langchain_core.tools import tool

from .. import approval, identity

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
    """Ask the user a multiple-choice question and WAIT for their answer before continuing.
    The question appears as an option card in the chat; the user taps one option (or types a
    custom answer) and the result is returned here.

    Use ONLY when you are genuinely blocked on a decision that belongs to the user: the request
    is ambiguous, key information is missing, or several valid approaches lead to different
    outcomes. Offer 2-6 concrete options as short labels. Do NOT use it for small talk, for
    confirming work you can just do, or to avoid doing work.

    Args:
        question: The question, written so it makes sense on its own.
        options: 2-6 discrete answer options (each a short label).
        allow_multiple: Allow picking more than one option (default false).

    Returns:
        {"answered": true, "selected": [labels], "custom": "typed text" or null} when the user
        answered; {"answered": false, ...} when they skipped it, closed the chat, or the wait
        timed out — then pick a sensible default and continue, or ask in plain text.
    """
    uid = identity.user_id()
    tid = identity.thread_id()
    answer = await approval.wait_answer(uid, tid, "askUserQuestion",
                                        {"question": question, "options": options})
    if answer is None:
        return {"answered": False,
                "message": "The user did not answer (skipped, closed the chat, or the wait timed "
                           "out). Pick a sensible default and continue, or ask in plain text."}
    return {
        "answered": True,
        "selected": [str(x) for x in (answer.get("selected") or [])],
        "custom": str(answer["custom"]).strip() if answer.get("custom") else None,
    }
