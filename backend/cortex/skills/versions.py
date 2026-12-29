"""Private full-package backups for personal and installed skills."""
import hashlib
import shutil
import tempfile
import threading
import time
from functools import wraps
from pathlib import Path

from . import market, model, store

_lock = threading.RLock()
KEEP = 20


def _root(uid, source):
    if source == "custom":
        return store.my_skills_root(uid)
    if source == "installed":
        return store.installed_root(uid)
    raise ValueError("仅支持个人和已安装技能")


def read_files(folder):
    if folder.is_symlink():
        raise ValueError("不支持符号链接")
    return {f.relative_to(folder).as_posix(): f.read_bytes() for f in market._skill_files(folder)}


def _summary(folder, version):
    md = folder / "SKILL.md"
    if folder.is_symlink() or md.is_symlink() or not md.is_file():
        raise FileNotFoundError("技能版本不存在")
    skill = model.parse_skill_md(md.read_text(encoding="utf-8"))
    if not skill:
        raise ValueError("技能内容无效")
    digest = hashlib.sha256()
    paths = []
    for path in market._skill_files(folder):
        rel = path.relative_to(folder).as_posix()
        paths.append(rel)
        if not version:
            digest.update(rel.encode() + b"\0" + hashlib.sha256(path.read_bytes()).digest())
    return dict(id=version, timestamp=(int(version) if version else md.stat().st_mtime_ns)//1000000,
                name=skill.name, description=skill.description, body=skill.body,
                files=paths, digest=digest.hexdigest() if not version else None)


def _history(root, name):
    base = root / ".versions" / name
    return sorted((p for p in base.glob("*") if p.name.isdigit() and p.is_dir()), reverse=True)


def history(uid, name, source):
    root = _root(uid, source)
    n = market._validate_name(name)
    with _lock:
        return [_summary(root / n, "")] + [_summary(p, p.name) for p in _history(root, n)]


def _commit(root, old, new, staged):
    """Only swap a fully validated package into place. Retain the old directory."""
    src, dst = root / old, root / new
    if src.is_symlink() or dst.is_symlink():
        raise ValueError("不支持符号链接")
    if old != new and dst.exists():
        raise ValueError(f"名称 /{new} 已被占用")
    before = root / ".versions" / old
    after = root / ".versions" / new
    backup = after / str(time.time_ns())
    if not src.exists() and sum(
            1 for d in root.iterdir() if not d.name.startswith(".") and (d / "SKILL.md").is_file()
    ) >= model.MAX_USER_SKILLS:
        raise ValueError(f"此来源的技能数量已达上限 {model.MAX_USER_SKILLS}，请先移除不使用的技能")
    if src.exists():
        if old != new and before.exists():
            before.rename(after)
        after.mkdir(parents=True, exist_ok=True)
        src.rename(backup)
    try:
        staged.rename(dst)
    except OSError:
        if backup.exists():
            backup.rename(src)
        if old != new and after.exists():
            after.rename(before)
        raise
    for path in _history(root, new)[KEEP:]:
        shutil.rmtree(path, ignore_errors=True)


def replace(root: Path, name: str, entries, *, old=None):
    with _lock:
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root, prefix=".stage-") as temp:
            staged = Path(temp) / "package"
            staged.mkdir()
            for rel, data in entries:
                if Path(rel).is_absolute() or ".." in Path(rel).parts:
                    raise ValueError("文件路径不合法")
                path = staged / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as out:
                    out.write(data)
            if sum(f.stat().st_size for f in market._skill_files(staged)) > model.MAX_SHARED_SKILL_BYTES:
                raise ValueError("技能文件总大小超过 5MB 上限")
            md = staged / "SKILL.md"
            skill = model.parse_skill_md(md.read_text(encoding="utf-8"))
            if not skill or skill.name != name:
                raise ValueError("技能名称不匹配")
            _commit(root, old or name, name, staged)


def rollback(uid, name, source, version, expected):
    root = _root(uid, source)
    n = market._validate_name(name)
    with _lock:
        if _summary(root / n, "")["digest"] != expected:
            raise ValueError("技能已更新，请重新打开版本历史")
        folder = next((p for p in _history(root, n) if p.name == version), None)
        if not folder or folder.is_symlink():
            raise FileNotFoundError("技能版本不存在")
        entries = read_files(folder)
        if source == "custom":
            from .editor import _render_skill_md
            skill = model.parse_skill_md(entries["SKILL.md"].decode())
            if skill and skill.name != n:
                entries["SKILL.md"] = _render_skill_md(n, skill.description, skill.category, skill.body).encode()
        replace(root, n, entries.items())


def serialized(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        with _lock:
            return fn(*args, **kwargs)
    return wrapped
