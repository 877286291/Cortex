"""Skill registry: named instruction packs the user invokes with a ``/<name>`` command.

Skills live in two places:

- **builtin** — ``cortex/builtin_skills/<name>/SKILL.md`` (shipped with the backend image)
- **custom** — the user's workspace ``skills/<name>/SKILL.md`` (created by the user
  or by the agent on request)

Each ``SKILL.md`` is markdown with a small YAML-style frontmatter::

    ---
    name: deep-research
    description: 一句话说明
    ---
    技能正文（给模型的指令）

Invoking a skill needs no new tool: when the last user message starts with
``/<name>``, the coordinator folds the skill's body into the system prompt
(``skill_prompt_section``) and the model follows it for that turn.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from . import files

#: Skill names are short slugs — this is also what the ``/<name>`` command matches.
NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")

#: ``/<name>`` at the start of the message; the rest (after one+ whitespace) is the argument.
SKILL_CMD_RE = re.compile(r"^/([A-Za-z0-9][A-Za-z0-9-]{0,63})(?:[ \t\r\n]+(.*))?$", re.DOTALL)

MAX_SKILL_FILE_BYTES = 256 * 1024
MAX_SKILL_BODY_CHARS = 16_000
MAX_DESCRIPTION_CHARS = 200
MAX_USER_SKILLS = 50
MAX_LIST_ITEMS = 50

BUILTIN_DIR = Path(__file__).parent / "builtin_skills"

_builtin_cache: Optional[dict[str, "Skill"]] = None


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    body: str
    source: str  # "builtin" | "custom"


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
    name = meta.get("name", "").strip().lower()
    if not NAME_RE.fullmatch(name):
        return None
    body = "\n".join(lines[end_idx + 1:]).strip()
    if not body:
        return None
    if len(body) > MAX_SKILL_BODY_CHARS:
        body = body[:MAX_SKILL_BODY_CHARS] + "\n…（技能内容过长，已截断）"
    description = (meta.get("description", "").strip() or name)[:MAX_DESCRIPTION_CHARS]
    return Skill(name=name, description=description, body=body, source=source)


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


def user_skills(uid: str, root: Optional[Path] = None) -> dict[str, Skill]:
    """Skills the user defined in their workspace (``skills/<name>/SKILL.md``).

    ``root`` overrides the workspace root (tests); broken/oversized files are skipped.
    """
    base = root if root is not None else files.workspace_root(uid)
    out: dict[str, Skill] = {}
    skills_dir = base / "skills"
    if not skills_dir.is_dir():
        return out
    try:
        entries = sorted(skills_dir.iterdir())
    except OSError:
        return out
    for entry in entries:
        if len(out) >= MAX_USER_SKILLS:
            break
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        md = entry / "SKILL.md"
        if not md.is_file():
            continue
        try:
            if md.stat().st_size > MAX_SKILL_FILE_BYTES:
                continue
            text = md.read_text(encoding="utf-8", errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        skill = parse_skill_md(text, source="custom")
        if skill is not None and skill.name not in out:
            out[skill.name] = skill
    return out


def list_skills(uid: str) -> list[Skill]:
    """Merged skill list for the user: builtins first, then custom (name-deduped)."""
    builtin = builtin_skills()
    merged = [builtin[n] for n in sorted(builtin)]
    try:
        custom = user_skills(uid)
    except (ValueError, OSError):
        custom = {}
    for n in sorted(custom):
        if n not in builtin and len(merged) < MAX_LIST_ITEMS:
            merged.append(custom[n])
    return merged


def resolve_skill(uid: str, name: str) -> Optional[Skill]:
    """Resolve a skill by name (builtins win over same-named custom skills)."""
    n = (name or "").strip().lower()
    if not n:
        return None
    skill = builtin_skills().get(n)
    if skill is not None:
        return skill
    try:
        return user_skills(uid).get(n)
    except (ValueError, OSError):
        return None


def parse_skill_command(text: str) -> Optional[tuple[str, str]]:
    """``/name 参数`` -> (name, argument); None when the message is not a skill command.

    The command must be the FIRST token of the message (whitespace-only prefix ok).
    """
    m = SKILL_CMD_RE.match((text or "").strip())
    if not m:
        return None
    return m.group(1).lower(), (m.group(2) or "").strip()


def format_skill_list(skills: list[Skill], limit: int = 20) -> str:
    """``/name（description）`` joined by 、 — for prompt injection, empty when none."""
    return "、".join(f"/{s.name}（{s.description}）" for s in skills[:limit])


def skill_prompt_section(uid: str, user_text: str) -> str:
    """System-prompt section for a ``/<skill>`` command in the latest user message.

    - known skill -> its instructions (the model must follow them this turn)
    - unknown /name -> tell the model it is not installed and list what exists
    - no command -> "" (nothing to inject)
    """
    parsed = parse_skill_command(user_text or "")
    if parsed is None:
        return ""
    name, args = parsed
    skill = resolve_skill(uid, name)
    if skill is None:
        avail = format_skill_list(list_skills(uid)) or "（无）"
        return (
            "\n\n# 技能命令（未识别）\n"
            f"用户输入了 `/{name}`，但这不是已安装的技能；不要把它当作普通指令执行。\n"
            f"当前可用技能：{avail}\n"
            "请简短告知用户该技能不存在，列出最接近的可用技能供选择，"
            "或询问用户是否希望把某套流程创建为新技能（见 skills 工具说明）。"
        )
    args_line = f"用户参数：{args}" if args else "用户参数：无（技能说明本身即任务）"
    return (
        "\n\n# 激活的技能（用户通过指令调用，本轮必须遵循）\n"
        f"技能：/{skill.name} —— {skill.description}\n"
        f"{args_line}\n"
        "技能指令如下，严格按其步骤与输出格式执行；用户参数与技能说明冲突时，以用户参数为准：\n\n"
        f"{skill.body}"
    )
