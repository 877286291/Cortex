"""My-skills CRUD: agent save_skill tool + Explore edit/upload endpoints.

All operations target the user's hidden store (``~/.cortex/skills/<uid>/``).
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from . import model, store, versions
from .market import _validate_name as market_validate


def _clean_category(category: Optional[str]) -> Optional[str]:
    c = (category or "").strip().lower() or None
    if c is not None and not model.CATEGORY_RE.fullmatch(c):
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
    n = market_validate(name)
    d = store.my_skills_root(uid) / n
    md = d / "SKILL.md"
    if not md.is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    s = model.parse_skill_md(md.read_text(encoding="utf-8", errors="strict"), source="custom")
    if s is None:
        raise ValueError(f"技能 /{n} 格式不正确，无法读取")
    try:
        helper_files = sorted(
            f.relative_to(d).as_posix()
            for f in d.rglob("*")
            if f.is_file() and f.name not in ("SKILL.md", model.SHARED_META_FILE)
        )
    except OSError:
        helper_files = []
    return {"name": s.name, "description": s.description, "category": s.category,
            "body": s.body, "files": helper_files}


def _write_my_skill(uid: str, name: str, description: str, category: Optional[str], body: str, old=None) -> model.Skill:
    """Create/overwrite SKILL.md in the hidden store (helper files untouched)."""
    desc = (description or "").strip()[:model.MAX_DESCRIPTION_CHARS] or name
    body_t = (body or "").strip()
    if not body_t:
        raise ValueError("技能正文不能为空")
    if len(body_t) > model.MAX_SKILL_BODY_CHARS:
        raise ValueError("技能正文过长")
    root = store.my_skills_root(uid)
    text = _render_skill_md(name, desc, _clean_category(category), body_t)
    s = model.parse_skill_md(text, source="custom")
    if not s or s.name != name:
        raise ValueError("技能格式不正确")
    entries = versions.read_files(root / (old or name))
    entries["SKILL.md"] = text.encode()
    versions.replace(root, name, entries.items(), old=old)
    return s


@versions.serialized
def save_my_skill(uid: str, name: str, description: str, body: str,
                  category: Optional[str] = None) -> model.Skill:
    """Create or fully overwrite one of the user's OWN skills (agent tool)."""
    n = market_validate(name)
    return _write_my_skill(uid, n, description, category, body)


@versions.serialized
def edit_my_skill(uid: str, current: str, new_name: Optional[str], description: str,
                  category: Optional[str], body: str) -> model.Skill:
    """Edit one of the user's own skills; renames the dir (helpers included)
    when ``new_name`` differs. The new name must be free."""
    n = market_validate(current)
    d = store.my_skills_root(uid) / n
    if not (d / "SKILL.md").is_file():
        raise FileNotFoundError(f"你没有技能 /{n}")
    nn = market_validate(new_name or n)
    return _write_my_skill(uid, nn, description, category, body, old=n)


@versions.serialized
def create_my_skill(uid, name, description, category, body):
    n = market_validate(name)
    if store.resolve_skill(uid, n) or (store.my_skills_root(uid) / n).exists():
        raise ValueError("技能名称已被占用")
    return _write_my_skill(uid, n, description, category, body)


@versions.serialized
def upload_my_skill(uid: str, name: str, entries: list[tuple[str, bytes]]) -> model.Skill:
    """Import a skill folder into the hidden store (Explore 上传技能).

    ``entries`` are (relpath, bytes); must contain SKILL.md whose frontmatter
    name matches ``name``.
    """
    n = market_validate(name)
    rels: list[tuple[str, bytes]] = []
    for rel, data in entries:
        p = Path(rel.replace("\\", "/").lstrip("/"))
        if p.is_absolute() or not p.parts or ".." in p.parts:
            raise ValueError("文件路径不合法")
        rels.append((str(p), data))
    total = sum(len(data) for _, data in rels)
    if total > model.MAX_SHARED_SKILL_BYTES:
        raise ValueError("技能文件总大小超过 5MB 上限")
    # Validate the incoming SKILL.md BEFORE touching the store. The old order
    # deleted the user's existing skill first and only then noticed the upload
    # was missing SKILL.md / malformed / mis-named — so a rejected import
    # destroyed the skill it was meant to replace.
    md_bytes = next((data for rel, data in rels if rel == "SKILL.md"), None)
    if md_bytes is None:
        raise ValueError("缺少 SKILL.md，无法导入")
    try:
        text = md_bytes.decode("utf-8")
    except UnicodeDecodeError:
        text = ""
    s = model.parse_skill_md(text, source="custom") if text else None
    if s is None:
        raise ValueError("SKILL.md 格式不正确（需要 name/description 头部和正文）")
    if s.name != n:
        raise ValueError(f"SKILL.md 内的名称是 {s.name}，与上传名称 {n} 不一致")
    if len(md_bytes) > model.MAX_SKILL_FILE_BYTES or len(dict(rels)) != len(rels):
        raise ValueError("SKILL.md 过大或文件路径重复")
    versions.replace(store.my_skills_root(uid), n, rels)
    return s
