"""Skill registry: named instruction packs the user invokes with a ``/<name>`` command.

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
(``skill_prompt_section``) and the model follows it for that turn.

Skills may ship helper files (e.g. a ``prompts/`` dir) next to SKILL.md. The
hidden stores are outside the user's workspace and therefore invisible to the
agent's file/exec tools, so on activation the skill's files are mirrored into
the workspace's hidden ``.skills/<name>/`` dir (``sync_skill_to_workspace``)
and the injected note tells the model where to find them.
"""
from __future__ import annotations

import json
import os
import re
import shutil
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import config, files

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
MAX_LIST_ITEMS = 50
#: Total size cap for one published skill directory (SKILL.md + helper files).
MAX_SHARED_SKILL_BYTES = 5 * 1024 * 1024

#: Publisher metadata stored next to a shared skill's SKILL.md.
SHARED_META_FILE = ".publish.json"

#: Workspace dir where an invoked skill's files are mirrored so the agent's
#: workspace tools (read/glob/exec) can reach them. Hidden from the UI file
#: tree (workspace_sandbox._skip_dir); the legacy skills/ migration skips dot
#: dirs, so this can never be swept up by it.
WS_SKILLS_DIRNAME = ".skills"

BUILTIN_DIR = Path(__file__).parent / "builtin_skills"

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


def my_skills_root(uid: str) -> Path:
    """The user's hidden dir of OWN skills (``~/.cortex/skills/<uid>/``)."""
    u = (uid or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", u):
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


def user_skills(uid: str, root: Optional[Path] = None) -> dict[str, Skill]:
    """The user's OWN skills, stored hidden (``~/.cortex/skills/<uid>/``).

    ``root`` overrides the my-skills root (tests); broken/oversized files are
    skipped. Legacy workspace ``skills/`` dirs are migrated on first access.
    """
    if root is not None:
        return _scan_skill_dirs(root, "custom", MAX_USER_SKILLS)
    try:
        _migrate_legacy_workspace_skills(uid)
    except (ValueError, OSError):
        pass
    return _scan_skill_dirs(my_skills_root(uid), "custom", MAX_USER_SKILLS)


def _scan_skill_dirs(skills_dir: Path, source: str, limit: int) -> dict[str, Skill]:
    """Scan ``<skills_dir>/<name>/SKILL.md`` entries into a name-keyed dict."""
    out: dict[str, Skill] = {}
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
            if md.stat().st_size > MAX_SKILL_FILE_BYTES:
                continue
            text = md.read_text(encoding="utf-8", errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        skill = parse_skill_md(text, source=source)
        if skill is not None and skill.name not in out:
            out[skill.name] = skill
    return out


def installed_root(uid: str) -> Path:
    """The user's hidden install dir (``~/.cortex/installed_skills/<uid>/``)."""
    u = (uid or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", u):
        raise ValueError("invalid user id")
    return config.INSTALLED_SKILLS_DIR / u


def installed_skills(uid: str) -> dict[str, Skill]:
    """Skills the user installed from the shared library (invocable, hidden)."""
    return _scan_skill_dirs(installed_root(uid), "installed", MAX_USER_SKILLS)


def shared_dir() -> Path:
    """Deployment-wide shared skill library (env-overridable, tests monkeypatch it)."""
    return config.SHARED_SKILLS_DIR


def _read_publish_meta(skill_dir: Path) -> dict[str, str]:
    """The skill's ``.publish.json`` (publisher info); {} when absent/corrupt."""
    meta_path = skill_dir / SHARED_META_FILE
    if not meta_path.is_file():
        return {}
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: str(v) for k, v in data.items() if isinstance(v, (str, int, float))}


def shared_skills() -> dict[str, Skill]:
    """Skills published by any user, keyed by name (live scan — content changes)."""
    base = shared_dir()
    out: dict[str, Skill] = {}
    if not base.is_dir():
        return out
    try:
        entries = sorted(base.iterdir())
    except OSError:
        return out
    for entry in entries:
        if len(out) >= MAX_SHARED_SKILLS:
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
        skill = parse_skill_md(text, source="shared")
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


def list_skills(uid: str) -> list[Skill]:
    """Marketplace view for the Explore page: builtins, custom, installed, shared.

    Name-deduped by precedence — a user's custom or installed copy hides a
    same-named shared entry; a same-named custom/installed never shadows a
    builtin, which stays authoritative.
    """
    builtin = builtin_skills()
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
        if n not in builtin and len(merged) < MAX_LIST_ITEMS:
            merged.append(custom[n])
    for n in sorted(installed):
        if n not in builtin and n not in custom and len(merged) < MAX_LIST_ITEMS:
            merged.append(installed[n])
    if len(merged) < MAX_LIST_ITEMS:
        shared = shared_skills()
        for n in sorted(shared):
            if n in builtin or n in custom or n in installed or len(merged) >= MAX_LIST_ITEMS:
                continue
            merged.append(shared[n])
    return merged


def available_skills(uid: str) -> list[Skill]:
    """Skills the user can actually invoke: builtin + custom + installed.

    Shared (marketplace-only) entries are excluded — they require an install.
    Feeds the composer ``/`` menu and the system prompt's skill list.
    """
    return [s for s in list_skills(uid) if s.source != "shared"]


def resolve_skill(uid: str, name: str) -> Optional[Skill]:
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

    def pick(skills: dict[str, Skill]) -> Optional[Skill]:
        if n in skills:
            return skills[n]
        for key, skill in skills.items():
            if key.lower() == fold:
                return skill
        return None

    skill = pick(builtin_skills())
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


# ── Publishing (shared skill library) ───────────────────────────────────────

def _validate_name(name: str) -> str:
    n = (name or "").strip()
    if not NAME_RE.fullmatch(n):
        raise ValueError("技能名称不合法（中文、字母、数字、连字符）")
    return n


def _copy_skill_dir(src: Path, dst: Path) -> None:
    """Replace ``dst`` with a copy of ``src`` (helper files included, size-capped).

    The publisher meta file is never carried over in either direction.
    """
    total = 0
    for f in src.rglob("*"):
        if f.is_file() and f.name != SHARED_META_FILE:
            total += f.stat().st_size
    if total > MAX_SHARED_SKILL_BYTES:
        raise ValueError("技能文件总大小超过 5MB 上限，无法发布")
    if dst.exists():
        shutil.rmtree(dst, ignore_errors=True)
    dst.parent.mkdir(parents=True, exist_ok=True)
    for f in sorted(src.rglob("*")):
        if f.is_file() and f.name != SHARED_META_FILE:
            target = dst / f.relative_to(src)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, target)


def publish_skill(uid: str, name: str, owner_name: str) -> Skill:
    """Publish the user's workspace skill to the deployment-wide shared library.

    Only custom (workspace) skills are publishable — builtins are already
    available to everyone. Re-publishing is allowed for the owner only (it
    updates the published copy); a name owned by another user is rejected.
    """
    n = _validate_name(name)
    if builtin_skills().get(n) is not None:
        raise ValueError("与内置技能同名，内置技能已对所有人可用，无需发布")
    src = my_skills_root(uid) / n
    md = src / "SKILL.md"
    if not src.is_dir() or not md.is_file():
        raise FileNotFoundError(f"你还没有可发布的技能 /{n}")
    try:
        skill = parse_skill_md(md.read_text(encoding="utf-8", errors="strict"))
    except (OSError, UnicodeDecodeError):
        raise ValueError("SKILL.md 读取失败，无法发布")
    if skill is None:
        raise ValueError("SKILL.md 格式不正确（需要 name/description 头部和正文），无法发布")
    if skill.name != n:
        raise ValueError(f"SKILL.md 内的名称是 {skill.name}，与目录名 {n} 不一致，无法发布")
    existing = shared_skills().get(n)
    if existing is not None and existing.owner_uid and existing.owner_uid != uid:
        raise ValueError(f"已有 {existing.publisher or '其他用户'} 发布的同名共享技能，请换一个名称")
    dst = shared_dir() / n
    _copy_skill_dir(src, dst)
    (dst / SHARED_META_FILE).write_text(
        json.dumps(
            {
                "owner_uid": uid,
                "owner_name": (owner_name or uid or "用户").strip()[:64],
                "published_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    return shared_skills().get(n) or skill


def unpublish_skill(uid: str, name: str) -> None:
    """Remove a shared skill from the library (publisher only)."""
    n = _validate_name(name)
    dst = shared_dir() / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    owner = _read_publish_meta(dst).get("owner_uid")
    if owner and owner != uid:
        raise PermissionError("只有发布人可以下架该技能")
    shutil.rmtree(dst, ignore_errors=True)


def install_skill(uid: str, name: str) -> Optional[Skill]:
    """Install a shared skill for the user: copy it into the hidden install dir
    (``~/.cortex/installed_skills/<uid>/<name>/``) — NOT the workspace.

    From then on the user can invoke /<name> (resolution: builtin > custom >
    installed). The copy is a snapshot: a later re-publish by the owner does
    NOT update existing installs.
    """
    n = _validate_name(name)
    src = shared_dir() / n
    if not src.is_dir() or not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    dst = installed_root(uid) / n
    _copy_skill_dir(src, dst)
    return installed_skills(uid).get(n)


def uninstall_skill(uid: str, name: str) -> None:
    """Remove the user's installed copy — the skill becomes unavailable to them
    (they can re-install it any time from the Explore page)."""
    n = _validate_name(name)
    dst = installed_root(uid) / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你还没有安装技能 /{n}")
    shutil.rmtree(dst, ignore_errors=True)
    _drop_workspace_copy(uid, n)


def _skill_dir_files(d: Path) -> list[tuple[str, bytes]]:
    """All files of a skill dir as (relpath, bytes), sorted — meta files excluded."""
    out: list[tuple[str, bytes]] = []
    try:
        for f in sorted(d.rglob("*")):
            if f.is_file() and f.name != SHARED_META_FILE:
                out.append((str(f.relative_to(d)), f.read_bytes()))
    except OSError:
        pass
    return out


def _dir_signature(d: Path) -> tuple | None:
    """(count, total_size, sorted (relpath, mtime_ns, size) tuples) of a skill
    dir's files (meta excluded); None on any stat/read failure."""
    try:
        entries = []
        for f in sorted(d.rglob("*")):
            if f.is_file() and f.name != SHARED_META_FILE:
                st = f.stat()
                entries.append((f.relative_to(d).as_posix(), st.st_mtime_ns, st.st_size))
        return (len(entries), sum(e[2] for e in entries), tuple(entries))
    except OSError:
        return None


def has_skill_update(uid: str, name: str) -> bool:
    """True when the user's INSTALLED copy differs from the current published
    version (content-based) — i.e. the owner re-published after the install."""
    n = _validate_name(name)
    src = shared_dir() / n
    dst = installed_root(uid) / n
    if not (src / "SKILL.md").is_file() or not (dst / "SKILL.md").is_file():
        return False
    # Fast path: stat metadata only (mtime/size per file). A re-publish is a
    # fresh copy with new mtimes, so a metadata match means an identical
    # copy; only on a mismatch fall back to the full byte comparison. This
    # runs for EVERY installed skill on each GET /agent/skills — which the
    # composer re-fetches on mount and after every finished run.
    if _dir_signature(src) == _dir_signature(dst):
        return False
    return _skill_dir_files(src) != _skill_dir_files(dst)


def update_skill(uid: str, name: str) -> Optional[Skill]:
    """Re-copy the current published version over the user's installed copy
    (一键更新 — the update half of the snapshot install semantics)."""
    n = _validate_name(name)
    src = shared_dir() / n
    dst = installed_root(uid) / n
    if not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在（可能已下架）")
    if not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你还没有安装技能 /{n}")
    _copy_skill_dir(src, dst)
    return installed_skills(uid).get(n)


def restore_skill(uid: str, name: str) -> Optional[Skill]:
    """Copy the PUBLISHED version of a shared skill back into the publisher's
    own hidden skill store (``~/.cortex/skills/<uid>/<name>/``) — publisher only.

    This is the "取回" path: after it, the skill shows up again as a normal
    我的 (custom) skill (editable) and re-publishing updates the shared copy.
    """
    n = _validate_name(name)
    src = shared_dir() / n
    if not src.is_dir() or not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    owner = _read_publish_meta(src).get("owner_uid")
    if owner and owner != uid:
        raise PermissionError("只有发布人可以取回该技能")
    dst = my_skills_root(uid) / n
    _copy_skill_dir(src, dst)
    return user_skills(uid).get(n)


def delete_skill(uid: str, name: str) -> None:
    """Delete the user's own copy of a skill (``~/.cortex/skills/<uid>/<name>/``).

    Only touches the user's hidden skill store — builtins are untouchable and
    installed copies are removed via uninstall. A published shared version
    (if any) is left in place: the publisher can 取回 or 下架 it.
    """
    n = _validate_name(name)
    dst = my_skills_root(uid) / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    shutil.rmtree(dst, ignore_errors=True)
    _drop_workspace_copy(uid, n)


# ── My-skills CRUD (agent tool + Explore edit/upload endpoints) ────────────

def _clean_category(category: Optional[str]) -> Optional[str]:
    c = (category or "").strip().lower() or None
    if c is not None and not CATEGORY_RE.fullmatch(c):
        c = None
    return c


def _render_skill_md(name: str, description: str, category: Optional[str], body: str) -> str:
    lines = ["---", f"name: {name}", f"description: {description}"]
    if category:
        lines.append(f"category: {category}")
    lines += ["---", "", body.strip()]
    return "\n".join(lines) + "\n"


def get_my_skill_content(uid: str, name: str) -> dict:
    """Full editable content of one of the user's own skills (Explore 编辑).

    ``files`` lists the skill's helper files (relative paths, SKILL.md
    excluded) so the agent knows what ships with the skill.
    """
    n = _validate_name(name)
    d = my_skills_root(uid) / n
    md = d / "SKILL.md"
    if not md.is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    s = parse_skill_md(md.read_text(encoding="utf-8", errors="strict"), source="custom")
    if s is None:
        raise ValueError(f"技能 /{n} 格式不正确，无法读取")
    try:
        helper_files = sorted(
            f.relative_to(d).as_posix()
            for f in d.rglob("*")
            if f.is_file() and f.name not in ("SKILL.md", SHARED_META_FILE)
        )
    except OSError:
        helper_files = []
    return {"name": s.name, "description": s.description, "category": s.category,
            "body": s.body, "files": helper_files}


def _write_my_skill(uid: str, name: str, description: str, category: Optional[str], body: str) -> Skill:
    """Create/overwrite SKILL.md in the hidden store (helper files untouched)."""
    desc = (description or "").strip()[:MAX_DESCRIPTION_CHARS] or name
    body_t = (body or "").strip()
    if not body_t:
        raise ValueError("技能正文不能为空")
    if len(body_t) > MAX_SKILL_BODY_CHARS:
        raise ValueError("技能正文过长")
    d = my_skills_root(uid) / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(_render_skill_md(name, desc, _clean_category(category), body_t), encoding="utf-8")
    s = parse_skill_md((d / "SKILL.md").read_text(encoding="utf-8"), source="custom")
    assert s is not None  # we just rendered it
    return s


def save_my_skill(uid: str, name: str, description: str, body: str,
                  category: Optional[str] = None) -> Skill:
    """Create or fully overwrite one of the user's OWN skills (agent tool)."""
    n = _validate_name(name)
    return _write_my_skill(uid, n, description, category, body)


def edit_my_skill(uid: str, current: str, new_name: Optional[str], description: str,
                  category: Optional[str], body: str) -> Skill:
    """Edit one of the user's own skills; renames the dir (helpers included)
    when ``new_name`` differs. The new name must be free."""
    n = _validate_name(current)
    d = my_skills_root(uid) / n
    if not (d / "SKILL.md").is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    nn = _validate_name(new_name or n)
    if nn != n:
        target = my_skills_root(uid) / nn
        if target.exists():
            raise ValueError(f"名称 /{nn} 已被占用")
        shutil.move(str(d), str(target))
        d = target
    return _write_my_skill(uid, nn, description, category, body)


def upload_my_skill(uid: str, name: str, entries: list[tuple[str, bytes]]) -> Skill:
    """Import a skill folder into the hidden store (Explore 上传技能).

    ``entries`` are (relpath, bytes); must contain SKILL.md whose frontmatter
    name matches ``name``.
    """
    n = _validate_name(name)
    rels: list[tuple[str, bytes]] = []
    for rel, data in entries:
        p = Path(rel.replace("\\", "/").lstrip("/"))
        if p.is_absolute() or not p.parts or ".." in p.parts:
            raise ValueError("文件路径不合法")
        rels.append((str(p), data))
    total = sum(len(data) for _, data in rels)
    if total > MAX_SHARED_SKILL_BYTES:
        raise ValueError("技能文件总大小超过 5MB 上限")
    d = my_skills_root(uid) / n
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    saw_skill_md = False
    for rel, data in rels:
        target = d / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        if rel == "SKILL.md":
            saw_skill_md = True
    if not saw_skill_md:
        shutil.rmtree(d, ignore_errors=True)
        raise ValueError("缺少 SKILL.md，无法导入")
    s = parse_skill_md((d / "SKILL.md").read_text(encoding="utf-8", errors="strict"), source="custom")
    if s is None:
        shutil.rmtree(d, ignore_errors=True)
        raise ValueError("SKILL.md 格式不正确（需要 name/description 头部和正文）")
    if s.name != n:
        shutil.rmtree(d, ignore_errors=True)
        raise ValueError(f"SKILL.md 内的名称是 {s.name}，与上传名称 {n} 不一致")
    return s


def parse_skill_command(text: str) -> Optional[tuple[str, str]]:
    """``/name 参数`` -> (name, argument); None when the message is not a skill command.

    The command must be the FIRST token of the message (whitespace-only prefix ok).
    """
    m = SKILL_CMD_RE.match((text or "").strip())
    if not m:
        return None
    # case is preserved — resolve_skill falls back to a case-insensitive match
    return m.group(1), (m.group(2) or "").strip()


def format_skill_list(skills: list[Skill], limit: int = 20) -> str:
    """``/name（description）`` joined by 、 — for prompt injection, empty when none."""
    return "、".join(f"/{s.name}（{s.description}）" for s in skills[:limit])


def _skill_dir_on_disk(uid: str, skill: Skill) -> Optional[Path]:
    """The skill's directory in the hidden store (or the builtin dir); None when
    it has vanished (deleted mid-session). Falls back to a case-insensitive
    match (resolve_skill tolerates case drift)."""
    if skill.source == "builtin":
        d = BUILTIN_DIR / skill.name
        return d if d.is_dir() else None
    try:
        root = my_skills_root(uid) if skill.source == "custom" else installed_root(uid)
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


def sync_skill_to_workspace(uid: str, skill: Skill) -> Optional[tuple[str, list[str]]]:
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
        src_files = dict(_skill_dir_files(src))
        helpers = sorted(rel for rel in src_files if rel != "SKILL.md")
        if not helpers:
            return None
        dst = files.workspace_root(uid) / WS_SKILLS_DIRNAME / skill.name
        dst.mkdir(parents=True, exist_ok=True)
        # prune stale files (skill edited / re-uploaded since the last sync)
        for f in sorted(dst.rglob("*")):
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
        return f"{WS_SKILLS_DIRNAME}/{skill.name}", helpers
    except (OSError, ValueError):
        return None


def _drop_workspace_copy(uid: str, name: str) -> None:
    """Remove the workspace mirror of a skill (best-effort, on delete/uninstall)."""
    try:
        d = files.workspace_root(uid) / WS_SKILLS_DIRNAME / name
        if d.is_dir():
            shutil.rmtree(d, ignore_errors=True)
    except (ValueError, OSError):
        pass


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
