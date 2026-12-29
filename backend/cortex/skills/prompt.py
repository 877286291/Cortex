"""Skill activation: ``/<name>`` command parsing and system-prompt injection.

When the last user message starts with ``/<name>``, ``skill_prompt_section``
returns the text the coordinator appends to the system prompt — the skill's
instructions (this turn must follow them), plus a file listing when the
skill ships helper files (mirrored into the workspace by
:func:`sync_skill_to_workspace`).
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Optional

from . import model, store
from .. import files, identity


def parse_skill_command(text: str) -> Optional[tuple[str, str]]:
    """``/name 参数`` -> (name, argument); None when the message is not a skill command.

    The command must be the FIRST token of the message (whitespace-only prefix ok).
    """
    m = model.SKILL_CMD_RE.match((text or "").strip())
    if not m:
        return None
    # case is preserved — resolve_skill falls back to a case-insensitive match
    return m.group(1), (m.group(2) or "").strip()


def format_skill_list(skills: list[model.Skill], limit: int = 20) -> str:
    """``/name（description）`` joined by 、 — for prompt injection, empty when none."""
    return "、".join(f"/{s.name}（{s.description}）" for s in skills[:limit])


def _skill_dir_on_disk(uid: str, skill: model.Skill) -> Optional[Path]:
    """The skill's directory in the hidden store (or the builtin dir); None when
    it has vanished (deleted mid-session). Falls back to a case-insensitive
    match (resolve_skill tolerates case drift)."""
    if skill.source == "builtin":
        d = model.BUILTIN_DIR / skill.name
        return d if d.is_dir() else None
    try:
        root = store.my_skills_root(uid) if skill.source == "custom" else store.installed_root(uid)
    except ValueError:
        return None
    d = root / skill.name
    if d.is_dir():
        return d
    try:
        for entry in sorted(root.iterdir()):
            if entry.is_dir() and entry.name.lower() == skill.name.lower():
                return entry
    except OSError:
        pass
    return None


def sync_skill_to_workspace(uid: str, skill: model.Skill) -> Optional[tuple[str, list[str]]]:
    """Mirror the skill's files into the user's workspace so the agent's
    workspace tools can read them — the hidden skill stores are outside
    ``~/.cortex/workspaces/<uid>`` and invisible to read/glob/exec.

    Returns ``(workspace-relative dir, helper relpaths)`` when the skill ships
    helper files (anything besides SKILL.md); None for body-only skills or on
    any failure (best-effort: a failed mirror must never break activation).
    Idempotent — unchanged files are not rewritten, and stale files (removed
    from the skill since the last sync) are pruned.
    """
    try:
        src = _skill_dir_on_disk(uid, skill)
        if src is None:
            return None
        from .market import _skill_dir_files

        src_files = dict(_skill_dir_files(src))
        helpers = sorted(rel for rel in src_files if rel != "SKILL.md")
        dst = files.workspace_root(identity.workspace_id() if identity.project() else uid) / model.WS_SKILLS_DIRNAME / skill.name
        if dst.parent.is_symlink() or dst.is_symlink():
            return None
        if not helpers:
            if dst.is_dir():
                shutil.rmtree(dst)
            return None
        dst.mkdir(parents=True, exist_ok=True)
        # prune stale files (skill edited / re-uploaded since the last sync)
        for f in sorted(dst.rglob("*")):
            if f.is_symlink():
                f.unlink()
                continue
            if not f.is_file():
                continue
            try:
                rel = f.relative_to(dst).as_posix()
            except ValueError:
                continue
            if rel not in src_files:
                f.unlink(missing_ok=True)
        for d in sorted((p for p in dst.rglob("*") if p.is_dir()),
                        key=lambda p: len(p.parts), reverse=True):
            try:
                d.rmdir()
            except OSError:
                pass
        for rel, data in src_files.items():
            target = dst / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.is_file() or target.read_bytes() != data:
                tmp = target.with_name(target.name + ".tmp-sync")
                tmp.write_bytes(data)
                os.replace(tmp, target)
        return f"{model.WS_SKILLS_DIRNAME}/{skill.name}", helpers
    except (OSError, ValueError):
        return None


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
    skill = store.resolve_skill(uid, name)
    if skill is None:
        avail = format_skill_list(store.available_skills(uid)) or "（无）"
        return (
            "\n\n# 技能命令（未识别）\n"
            f"用户输入了 `/{name}`，但这不是已安装的技能；不要把它当作普通指令执行。\n"
            f"当前可用技能：{avail}\n"
            "请简短告知用户该技能不存在，列出最接近的可用技能供选择，"
            "或询问用户是否希望把某套流程创建为新技能。"
        )
    args_line = f"用户参数：{args}" if args else "用户参数：无（技能说明本身即任务）"
    note = (
        "\n\n# 激活的技能（用户通过指令调用，本轮必须遵循）\n"
        f"技能：/{skill.name} —— {skill.description}\n"
        f"{args_line}\n"
        "技能指令如下，严格按其步骤与输出格式执行；用户参数与技能说明冲突时，以用户参数为准：\n\n"
        f"{skill.body}"
    )
    synced = sync_skill_to_workspace(uid, skill)
    if synced is not None:
        ws_dir, helpers = synced
        shown = helpers[:40]
        listing = "\n".join(f"- {ws_dir}/{h}" for h in shown)
        if len(helpers) > 40:
            listing += f"\n- …（共 {len(helpers)} 个文件，仅列前 40）"
        note += (
            f"\n\n该技能自带附件文件，已同步到工作区 `{ws_dir}/`（工作区相对路径，"
            "read/glob/exec 均可按此路径访问；技能指令中出现的 prompts/ 等相对路径，"
            "请以该目录为基准拼接后再读取）：\n"
            f"{listing}"
        )
    return note
