"""Skill stores: the hidden per-user/deployment dirs, scanning, and resolution.

builtin > custom > installed — see the module docstring in :mod:`cortex.skills.model`
for the four-source design.
"""
from __future__ import annotations

import json
import re
import shutil
from dataclasses import replace
from pathlib import Path
from typing import Optional

from . import model
from .. import config, files, identity

_UID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")


def my_skills_root(uid: str) -> Path:
    """The user's hidden dir of OWN skills (``~/.cortex/skills/<uid>/``)."""
    u = (uid or "").strip()
    if u in {".", ".."} or not _UID_RE.fullmatch(u):
        raise ValueError("invalid user id")
    return config.MY_SKILLS_DIR / u


def _migrate_legacy_workspace_skills(uid: str) -> None:
    """One-time migration: the user's skills used to live in the workspace
    (``<workspace>/skills/<name>/``). Move each legacy dir into the hidden
    my-skills dir so the file tree no longer contains a skills folder.

    Rules (deterministic, silent): the hidden copy wins on a name conflict
    (the workspace copy is dropped); otherwise the workspace dir is moved.
    """
    base = files.workspace_root(uid) / "skills"
    if not base.is_dir():
        return
    try:
        entries = sorted(base.iterdir())
    except OSError:
        return
    cleaned = False
    for entry in entries:
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        if not (entry / "SKILL.md").is_file():
            continue
        try:
            dst = my_skills_root(uid) / entry.name
            if dst.is_dir():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(entry), str(dst))
            cleaned = True
        except OSError:
            continue
    if cleaned:
        try:
            if base.is_dir() and not any(base.iterdir()):
                base.rmdir()
        except OSError:
            pass


def user_skills(uid: str, root: Optional[Path] = None) -> dict[str, model.Skill]:
    """The user's OWN skills, stored hidden (``~/.cortex/skills/<uid>/``).

    ``root`` overrides the my-skills root (tests); broken/oversized files are
    skipped. Legacy workspace ``skills/`` dirs are migrated on first access.
    """
    if root is not None:
        return _scan_skill_dirs(root, "custom", model.MAX_USER_SKILLS)
    try:
        _migrate_legacy_workspace_skills(uid)
    except (ValueError, OSError):
        pass
    return _scan_skill_dirs(my_skills_root(uid), "custom", model.MAX_USER_SKILLS)


def _scan_skill_dirs(skills_dir: Path, source: str, limit: int) -> dict[str, model.Skill]:
    """Scan ``<skills_dir>/<name>/SKILL.md`` entries into a name-keyed dict."""
    out: dict[str, model.Skill] = {}
    if not skills_dir.is_dir():
        return out
    try:
        entries = sorted(skills_dir.iterdir())
    except OSError:
        return out
    for entry in entries:
        if len(out) >= limit:
            break
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        md = entry / "SKILL.md"
        if not md.is_file():
            continue
        try:
            if md.stat().st_size > model.MAX_SKILL_FILE_BYTES:
                continue
            text = md.read_text(encoding="utf-8", errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        skill = model.parse_skill_md(text, source=source)
        if skill is not None and skill.name not in out:
            out[skill.name] = skill
    return out


def installed_root(uid: str) -> Path:
    """The user's hidden install dir (``~/.cortex/installed_skills/<uid>/``)."""
    u = (uid or "").strip()
    if u in {".", ".."} or not _UID_RE.fullmatch(u):
        raise ValueError("invalid user id")
    return config.INSTALLED_SKILLS_DIR / u


def installed_skills(uid: str) -> dict[str, model.Skill]:
    """Skills the user installed from the shared library (invocable, hidden)."""
    return _scan_skill_dirs(installed_root(uid), "installed", model.MAX_USER_SKILLS)


def shared_dir() -> Path:
    """Deployment-wide shared skill library (env-overridable, tests monkeypatch it)."""
    return config.SHARED_SKILLS_DIR


def _read_publish_meta(skill_dir: Path) -> dict[str, str]:
    """The skill's ``.publish.json`` (publisher info); {} when absent/corrupt."""
    meta_path = skill_dir / model.SHARED_META_FILE
    if not meta_path.is_file():
        return {}
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: str(v) for k, v in data.items() if isinstance(v, (str, int, float))}


def shared_skills() -> dict[str, model.Skill]:
    """Skills published by any user, keyed by name (live scan — content changes)."""
    base = shared_dir()
    out: dict[str, model.Skill] = {}
    if not base.is_dir():
        return out
    try:
        entries = sorted(base.iterdir())
    except OSError:
        return out
    for entry in entries:
        if len(out) >= model.MAX_SHARED_SKILLS:
            break
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        md = entry / "SKILL.md"
        if not md.is_file():
            continue
        try:
            if md.stat().st_size > model.MAX_SKILL_FILE_BYTES:
                continue
            text = md.read_text(encoding="utf-8", errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        skill = model.parse_skill_md(text, source="shared")
        if skill is None or skill.name in out:
            continue
        meta = _read_publish_meta(entry)
        out[skill.name] = replace(
            skill,
            publisher=meta.get("owner_name") or None,
            owner_uid=meta.get("owner_uid") or None,
            published_at=meta.get("published_at") or None,
        )
    return out


def grant(skill: model.Skill) -> str | None:
    settings = identity.agent_settings()
    if not settings.get("skills", True) or settings.get("access") in {"files", "readonly"}:
        return None
    grants = settings.get("skillGrants")
    if grants is None:
        return "inherit"
    return grants.get(f"{skill.source}:{skill.name}")


def available_skills(uid: str) -> list[model.Skill]:
    """Invocable skills in precedence order, without scanning the marketplace."""
    builtin = model.builtin_skills()
    merged = [builtin[n] for n in sorted(builtin)]
    try:
        custom = user_skills(uid)
    except (ValueError, OSError):
        custom = {}
    try:
        installed = installed_skills(uid)
    except (ValueError, OSError):
        installed = {}
    for n in sorted(custom):
        if n not in builtin and len(merged) < model.MAX_LIST_ITEMS:
            merged.append(custom[n])
    for n in sorted(installed):
        if n not in builtin and n not in custom and len(merged) < model.MAX_LIST_ITEMS:
            merged.append(installed[n])
    return [s for s in merged if grant(s)]


def list_skills(uid: str) -> list[model.Skill]:
    """Explore also shows marketplace entries without an invocable copy."""
    merged = available_skills(uid)
    if len(merged) < model.MAX_LIST_ITEMS:
        names = {s.name for s in merged}
        shared = shared_skills()
        for n in sorted(shared):
            if len(merged) >= model.MAX_LIST_ITEMS:
                break
            if n not in names:
                merged.append(shared[n])
    return merged


def resolve_skill(uid: str, name: str) -> Optional[model.Skill]:
    skill = _resolve(uid, name)
    return skill if skill and grant(skill) else None


def _resolve(uid: str, name: str) -> Optional[model.Skill]:
    """Resolve a skill by name: builtin > the user's custom copy > installed.

    Names are case-sensitive, but a case-insensitive match is tried as a
    fallback so ``/my-skill`` still finds ``My-Skill``.

    The shared library itself never resolves — a shared skill is only usable
    after the user has installed it.
    """
    n = (name or "").strip()
    if not n:
        return None
    fold = n.lower()

    def pick(skills: dict[str, model.Skill]) -> Optional[model.Skill]:
        if n in skills:
            return skills[n]
        for key, skill in skills.items():
            if key.lower() == fold:
                return skill
        return None

    skill = pick(model.builtin_skills())
    if skill is not None:
        return skill
    try:
        skill = pick(user_skills(uid))
        if skill is not None:
            return skill
    except (ValueError, OSError):
        pass
    try:
        return pick(installed_skills(uid))
    except (ValueError, OSError):
        return None
