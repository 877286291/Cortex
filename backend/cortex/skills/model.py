"""Skill model: the four-source design, constants, and SKILL.md parsing.

Skills live in four places:

- **builtin** — ``cortex/builtin_skills/<name>/SKILL.md`` (shipped with the backend image)
- **custom** — ``MY_SKILLS_DIR/<uid>/<name>/SKILL.md`` (the user's own skills, made
  by the agent via save_skill or imported on the Explore page; hidden outside
  the workspace so the file tree stays user-files-only. Legacy copies in the
  workspace ``skills/`` dir are migrated automatically.)
- **installed** — ``INSTALLED_SKILLS_DIR/<uid>/<name>/SKILL.md`` (a hidden, per-user
  copy of a shared skill, made by 安装 on the Explore page; kept OUT of the
  workspace so the file tree stays clean)
- **shared** — the deployment-wide library ``SHARED_SKILLS_DIR/<name>/SKILL.md``
  (skills any user published from the Explore page; a ``.publish.json`` next to
  ``SKILL.md`` records the publisher). Shared skills are a MARKETPLACE: listed on
  the Explore page, but NOT invocable until a user installs one.

Invocability / resolution order on a name clash: builtin > custom > installed.
(The shared library itself never resolves directly.)

Each ``SKILL.md`` is markdown with a small YAML-style frontmatter::

    ---
    name: deep-research
    description: 一句话说明
    ---
    技能正文（给模型的指令）

Invoking a skill needs no new tool: when the last user message starts with
``/<name>``, the coordinator folds the skill's body into the system prompt
(:func:`cortex.skills.skill_prompt_section`) and the model follows it for that turn.

Skills may ship helper files (e.g. a ``prompts/`` dir) next to SKILL.md. The
hidden stores are outside the user's workspace and therefore invisible to the
agent's file/exec tools, so on activation the skill's files are mirrored into
the workspace's hidden ``.skills/<name>/`` dir (``sync_skill_to_workspace``)
and the injected note tells the model where to find them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

#: Skill names: CJK characters, letters (case preserved), digits and hyphens —
#: must start with a letter/digit/CJK char, ≤64 chars. Also what ``/<name>`` matches.
NAME_RE = re.compile(r"[一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63}")

#: Optional frontmatter ``category:`` — a display-grouping id chosen by the
#: uploader (the ids live on the frontend; unknown values fall back to 其他).
CATEGORY_RE = re.compile(r"[a-z0-9-]{1,32}")

#: ``/<name>`` at the start of the message; the rest (after one+ whitespace) is the argument.
SKILL_CMD_RE = re.compile(r"^/([一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63})(?:[ \t\r\n]+(.*))?$", re.DOTALL)

MAX_SKILL_FILE_BYTES = 256 * 1024
MAX_SKILL_BODY_CHARS = 16_000
MAX_DESCRIPTION_CHARS = 200
MAX_USER_SKILLS = 50
MAX_SHARED_SKILLS = 100
MAX_LIST_ITEMS = 2 * MAX_USER_SKILLS + MAX_SHARED_SKILLS + 100
#: Total size cap for one published skill directory (SKILL.md + helper files).
MAX_SHARED_SKILL_BYTES = 5 * 1024 * 1024

#: Publisher metadata stored next to a shared skill's SKILL.md.
SHARED_META_FILE = ".publish.json"

#: Workspace dir where an invoked skill's files are mirrored so the agent's
#: workspace tools (read/glob/exec) can reach them. Hidden from the UI file
#: tree (workspace_sandbox._skip_dir); the legacy skills/ migration skips dot
#: dirs, so this can never be swept up by it.
WS_SKILLS_DIRNAME = ".skills"

BUILTIN_DIR = Path(__file__).parent.parent / "builtin_skills"

_builtin_cache: Optional[dict[str, "Skill"]] = None


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    body: str
    source: str  # "builtin" | "custom" | "shared"
    # shared skills only: who published it and when
    publisher: Optional[str] = None
    owner_uid: Optional[str] = None
    published_at: Optional[str] = None
    # optional frontmatter category id (market grouping, picked at upload)
    category: Optional[str] = None


def clear_cache() -> None:
    """Drop the builtin scan cache (used by tests after touching builtin_skills/)."""
    global _builtin_cache
    _builtin_cache = None


def parse_skill_md(text: str, source: str = "custom") -> Optional[Skill]:
    """Parse one SKILL.md (frontmatter ``name``/``description`` + instruction body).

    Returns None when the file is not a usable skill (no frontmatter, invalid
    name, or empty body) so broken user files are skipped, never fatal.
    """
    t = (text or "").strip()
    if not t.startswith("---"):
        return None
    lines = t.split("\n")
    end_idx = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return None
    meta: dict[str, str] = {}
    for line in lines[1:end_idx]:
        if ":" in line:
            k, _, v = line.partition(":")
            k = k.strip()
            if k:
                meta[k] = v.strip().strip("\"'")
    name = meta.get("name", "").strip()
    if not NAME_RE.fullmatch(name):
        return None
    body = "\n".join(lines[end_idx + 1:]).strip()
    if not body:
        return None
    if len(body) > MAX_SKILL_BODY_CHARS:
        body = body[:MAX_SKILL_BODY_CHARS] + "\n…（技能内容过长，已截断）"
    description = (meta.get("description", "").strip() or name)[:MAX_DESCRIPTION_CHARS]
    category = (meta.get("category", "").strip().lower() or None)
    if category is not None and not CATEGORY_RE.fullmatch(category):
        category = None
    return Skill(name=name, description=description, body=body, source=source, category=category)


def builtin_skills() -> dict[str, Skill]:
    """All shipped skills, keyed by name (scan is cached — content is fixed per image)."""
    global _builtin_cache
    if _builtin_cache is None:
        out: dict[str, Skill] = {}
        if BUILTIN_DIR.is_dir():
            for entry in sorted(BUILTIN_DIR.iterdir()):
                md = entry / "SKILL.md"
                if not entry.is_dir() or not md.is_file():
                    continue
                try:
                    text = md.read_text(encoding="utf-8", errors="strict")
                except (OSError, UnicodeDecodeError):
                    continue
                skill = parse_skill_md(text, source="builtin")
                if skill is not None and skill.name not in out:
                    out[skill.name] = skill
        _builtin_cache = out
    return _builtin_cache
