"""Skill marketplace: publish / install / update / uninstall lifecycle.

The shared library (``SHARED_SKILLS_DIR``) is deployment-wide; installs are
per-user hidden snapshots in ``INSTALLED_SKILLS_DIR``.
"""
from __future__ import annotations

import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import model, store
from .. import files


def _validate_name(name: str) -> str:
    n = (name or "").strip()
    if not model.NAME_RE.fullmatch(n):
        raise ValueError("技能名称不合法（中文、字母、数字、连字符）")
    return n


def _skill_files(d: Path):
    """Regular files of a skill dir, sorted — meta files and SYMLINKS excluded.

    A symlink is skipped on purpose: ``is_file()``/``copy2``/``read_bytes`` all
    FOLLOW it, so a published skill carrying ``data -> /etc/passwd`` (or a link
    into another user's workspace) would be copied into every installer's
    directory and then mirrored into their workspace by
    :func:`skills.prompt.sync_skill_to_workspace` — an arbitrary-read channel.
    """
    for f in sorted(d.rglob("*")):
        if f.is_symlink() or f.name == model.SHARED_META_FILE:
            continue
        if f.is_file():
            yield f


def _copy_skill_dir(src: Path, dst: Path) -> None:
    """Replace ``dst`` with a copy of ``src`` (helper files included, size-capped).

    The publisher meta file is never carried over in either direction.
    """
    total = sum(f.stat().st_size for f in _skill_files(src))
    if total > model.MAX_SHARED_SKILL_BYTES:
        raise ValueError("技能文件总大小超过 5MB 上限，无法发布")
    if dst.exists():
        shutil.rmtree(dst, ignore_errors=True)
    dst.parent.mkdir(parents=True, exist_ok=True)
    for f in _skill_files(src):
        target = dst / f.relative_to(src)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, target)


def publish_skill(uid: str, name: str, owner_name: str) -> model.Skill:
    """Publish the user's workspace skill to the deployment-wide shared library.

    Only custom (workspace) skills are publishable — builtins are already
    available to everyone. Re-publishing is allowed for the owner only (it
    updates the published copy); a name owned by another user is rejected.
    """
    n = _validate_name(name)
    if model.builtin_skills().get(n) is not None:
        raise ValueError("与内置技能同名，内置技能已对所有人可用，无需发布")
    src = store.my_skills_root(uid) / n
    md = src / "SKILL.md"
    if not src.is_dir() or not md.is_file():
        raise FileNotFoundError(f"你还没有可发布的技能 /{n}")
    try:
        skill = model.parse_skill_md(md.read_text(encoding="utf-8", errors="strict"))
    except (OSError, UnicodeDecodeError):
        raise ValueError("SKILL.md 读取失败，无法发布")
    if skill is None:
        raise ValueError("SKILL.md 格式不正确（需要 name/description 头部和正文），无法发布")
    if skill.name != n:
        raise ValueError(f"SKILL.md 内的名称是 {skill.name}，与目录名 {n} 不一致，无法发布")
    existing = store.shared_skills().get(n)
    if existing is not None and existing.owner_uid and existing.owner_uid != uid:
        raise ValueError(f"已有 {existing.publisher or '其他用户'} 发布的同名共享技能，请换一个名称")
    dst = store.shared_dir() / n
    _copy_skill_dir(src, dst)
    (dst / model.SHARED_META_FILE).write_text(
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
    return store.shared_skills().get(n) or skill


def _assert_owner(shared_dir: Path, uid: str, action: str) -> None:
    """Publisher-only guard for 下架 / 取回.

    A MISSING owner is rejected too, not waved through: ``_read_publish_meta``
    returns ``{}`` for an absent/corrupt meta file, and the old
    ``if owner and owner != uid`` check therefore let ANY user delete or
    re-claim somebody else's shared skill just because the metadata was gone.
    """
    owner = store._read_publish_meta(shared_dir).get("owner_uid")
    if not owner:
        raise PermissionError(f"该共享技能缺少发布人信息，无法{action}（请联系部署管理员）")
    if owner != uid:
        raise PermissionError(f"只有发布人可以{action}该技能")


def unpublish_skill(uid: str, name: str) -> None:
    """Remove a shared skill from the library (publisher only)."""
    n = _validate_name(name)
    dst = store.shared_dir() / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    _assert_owner(dst, uid, "下架")
    shutil.rmtree(dst, ignore_errors=True)


def install_skill(uid: str, name: str) -> Optional[model.Skill]:
    """Install a shared skill for the user: copy it into the hidden install dir
    (``~/.cortex/installed_skills/<uid>/<name>/``) — NOT the workspace.

    From then on the user can invoke /<name> (resolution: builtin > custom >
    installed). The copy is a snapshot: a later re-publish by the owner does
    NOT update existing installs.
    """
    n = _validate_name(name)
    src = store.shared_dir() / n
    if not src.is_dir() or not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    dst = store.installed_root(uid) / n
    _copy_skill_dir(src, dst)
    return store.installed_skills(uid).get(n)


def uninstall_skill(uid: str, name: str) -> None:
    """Remove the user's installed copy — the skill becomes unavailable to them
    (they can re-install it any time from the Explore page)."""
    n = _validate_name(name)
    dst = store.installed_root(uid) / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你还没有安装技能 /{n}")
    shutil.rmtree(dst, ignore_errors=True)
    _drop_workspace_copy(uid, n)


def _skill_dir_files(d: Path) -> list[tuple[str, bytes]]:
    """All files of a skill dir as (relpath, bytes), sorted — meta files and
    symlinks excluded (see :func:`_skill_files`)."""
    out: list[tuple[str, bytes]] = []
    try:
        for f in _skill_files(d):
            out.append((str(f.relative_to(d)), f.read_bytes()))
    except OSError:
        pass
    return out


def _dir_signature(d: Path) -> tuple | None:
    """(count, total_size, sorted (relpath, mtime_ns, size) tuples) of a skill
    dir's files (meta and symlinks excluded); None on any stat/read failure."""
    try:
        entries = []
        for f in _skill_files(d):
            st = f.stat()
            entries.append((f.relative_to(d).as_posix(), st.st_mtime_ns, st.st_size))
        return (len(entries), sum(e[2] for e in entries), tuple(entries))
    except OSError:
        return None


def has_skill_update(uid: str, name: str) -> bool:
    """True when the user's INSTALLED copy differs from the current published
    version (content-based) — i.e. the owner re-published after the install."""
    n = _validate_name(name)
    src = store.shared_dir() / n
    dst = store.installed_root(uid) / n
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


def update_skill(uid: str, name: str) -> Optional[model.Skill]:
    """Re-copy the current published version over the user's installed copy
    (一键更新 — the update half of the snapshot install semantics)."""
    n = _validate_name(name)
    src = store.shared_dir() / n
    dst = store.installed_root(uid) / n
    if not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在（可能已下架）")
    if not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你还没有安装技能 /{n}")
    _copy_skill_dir(src, dst)
    return store.installed_skills(uid).get(n)


def restore_skill(uid: str, name: str) -> Optional[model.Skill]:
    """Copy the PUBLISHED version of a shared skill back into the publisher's
    own hidden skill store (``~/.cortex/skills/<uid>/<name>/``) — publisher only.

    This is the "取回" path: after it, the skill shows up again as a normal
    我的 (custom) skill (editable) and re-publishing updates the shared copy.
    """
    n = _validate_name(name)
    src = store.shared_dir() / n
    if not src.is_dir() or not (src / "SKILL.md").is_file():
        raise FileNotFoundError(f"共享技能 /{n} 不存在")
    _assert_owner(src, uid, "取回")
    dst = store.my_skills_root(uid) / n
    _copy_skill_dir(src, dst)
    return store.user_skills(uid).get(n)


def delete_skill(uid: str, name: str) -> None:
    """Delete the user's own copy of a skill (``~/.cortex/skills/<uid>/<name>/``).

    Only touches the user's hidden skill store — builtins are untouchable and
    installed copies are removed via uninstall. A published shared version
    (if any) is left in place: the publisher can 取回 or 下架 it.
    """
    n = _validate_name(name)
    dst = store.my_skills_root(uid) / n
    if not dst.is_dir() or not (dst / "SKILL.md").is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    shutil.rmtree(dst, ignore_errors=True)
    _drop_workspace_copy(uid, n)


def _drop_workspace_copy(uid: str, name: str) -> None:
    """Remove the workspace mirror of a skill (best-effort, on delete/uninstall)."""
    try:
        d = files.workspace_root(uid) / model.WS_SKILLS_DIRNAME / name
        if d.is_dir():
            shutil.rmtree(d, ignore_errors=True)
    except (ValueError, OSError):
        pass
