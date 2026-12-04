"""get_skill / save_skill — the agent's access to the user's own skill store.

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
async def get_skill(name: str) -> dict:
    """Read one of the user's OWN skills (name / description / category / full instruction
    body). Call this BEFORE save_skill when MODIFYING an existing skill, to get the current
    content. Only the user's own skills are readable here (not builtin or installed ones).
    The result also lists ``files`` — helper files shipped with the skill (relative paths
    like prompts/a.md); when the skill is invoked via /<name> they are synced into the
    workspace under ``.skills/<name>/`` and can be read with the read tool from there.

    Args:
        name: Exact skill name as listed (e.g. 周报助手 or my-skill; case preserved).
    """
    # the hidden skill store is disk I/O — off the event loop.
    return await asyncio.to_thread(skills.get_my_skill_content, _uid(), name)


@tool
async def save_skill(name: str, description: str, body: str, category: str | None = None) -> dict:
    """Create or overwrite one of the user's OWN skills. Use when the user asks to create,
    save or modify a skill (e.g. "把这套流程做成技能", "把第 3 步改成…"). For an existing
    skill, call get_skill first and pass the FULL updated content. The skill becomes
    invocable as /<name> immediately; the skill market (发布) stays a user action.

    Args:
        name: Skill name — Chinese / letters / digits / hyphens, ≤64 chars, no spaces; use EXACTLY the name the user asks for (case preserved, Chinese fine).
        description: One short Chinese sentence of what the skill does.
        body: The full instruction body (concrete steps + output format) — plain markdown, NO frontmatter.
        category: Optional market category id, one of: idea, research, writing, efficiency, language, engineering, other.
    """
    s = await asyncio.to_thread(skills.save_my_skill, _uid(), name, description, body, category)
    return {
        "ok": True,
        "name": s.name,
        "invocable_as": f"/{s.name}",
        "message": f"Saved skill /{s.name} — the user can now invoke it.",
    }
