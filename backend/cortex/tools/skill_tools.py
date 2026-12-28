"""Discover invocable skills and manage the user's own skills.

Skills are NO LONGER workspace files: they live in the hidden per-user store
(``~/.cortex/skills/<uid>/``), so the agent creates/edits them through these
tools instead of write/edit on workspace paths.
"""
from __future__ import annotations

import asyncio

from langchain_core.tools import tool

from .. import identity, skills


def _uid():
    uid = identity.user_id()
    if not uid:
        raise ValueError("no user identified for this request")
    return uid


@tool
async def list_skills() -> list[dict]:
    """List available /commands when the user asks about skills. Explicit /commands activate automatically."""
    available = await asyncio.to_thread(skills.available_skills, _uid())
    return [{"name": s.name, "description": s.description, "source": s.source} for s in available]


@tool
async def get_skill(name: str) -> dict:
    """Read a custom skill's full instructions and helper file names before editing.
    Use the exact name without '/'. Builtin and installed skills are read-only and unavailable here.
    """
    # the hidden skill store is disk I/O — off the event loop.
    return await asyncio.to_thread(skills.get_my_skill_content, _uid(), name)


@tool
async def save_skill(name: str, description: str, body: str, category: str | None = None) -> dict:
    """Create or overwrite a private /command on request. For edits, call get_skill first.

    Args:
        name: Exact name, 1–64 Chinese characters, letters, digits or hyphens. No leading hyphen.
        description: One short Chinese sentence.
        body: Full Markdown steps and output format without frontmatter.
        category: Optional idea, research, writing, efficiency, language, engineering or other.
    """
    s = await asyncio.to_thread(skills.save_my_skill, _uid(), name, description, body, category)
    return {
        "ok": True,
        "name": s.name,
        "invocable_as": f"/{s.name}",
        "message": f"Saved skill /{s.name} — the user can now invoke it.",
    }
