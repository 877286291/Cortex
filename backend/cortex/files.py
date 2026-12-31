"""Per-user workspace file access for the agent's file tools (mirrors files.ts).

Operates on the host bind-mounted home dir so no container round-trip is needed.
Every model-supplied path is resolved against the workspace root and rejected if
it escapes, so neither a model nor a prompt-injected instruction can touch
another user's files.
"""
from __future__ import annotations

import re
from pathlib import Path

from . import artifacts, config, projects

MAX_READ_BYTES = 256 * 1024
MAX_WRITE_BYTES = 1024 * 1024
MAX_GLOB_RESULTS = 200
WALK_LIMIT = 20_000
MAX_GREP_MATCHES = 200
MAX_LINE_LEN = 400
SKIP_DIRS = {
    "node_modules", ".git", ".cache", ".npm", ".local",
    "__pycache__", ".venv", "venv", ".next", "dist", "build",
    # The agent's own scratch space (config.WS_TMP_DIRNAME) — never a
    # deliverable, so it stays out of glob/grep/@-mention results.
    ".tmp", ".skills",
}


def workspace_root(user_id: str) -> Path:
    s = (user_id or "").strip().lower()
    if s in {".", ".."} or not (projects.valid_key(s) or re.fullmatch(r"[a-z0-9._-]{1,32}", s)):
        raise ValueError("invalid user id")
    return config.WORKSPACE_BASE / s


def resolve_in_workspace(user_id: str, rel_path: str) -> Path:
    """Resolve a workspace-relative path; reject absolute / escaping paths."""
    root = workspace_root(user_id)
    raw = (rel_path or "").strip()
    if raw.startswith("/"):
        raise ValueError('path must be workspace-relative (no leading "/"), e.g. "src/app.py"')
    # strip a leading ./
    raw = re.sub(r"^\./+", "", raw)
    if not raw:
        raise ValueError("empty path")
    abs_path = (root / raw).resolve()
    root_res = root.resolve()
    if abs_path != root_res and root_res not in abs_path.parents:
        raise ValueError("path escapes the workspace")
    return abs_path


def to_rel_path(root: Path, abs_path: Path) -> str:
    return abs_path.relative_to(root).as_posix()


def _stays_inside(root: Path, path: Path) -> bool:
    """True when ``path`` (following symlinks) still resolves inside ``root``.

    The walks below use ``is_dir()``/``is_file()``, which FOLLOW symlinks: one
    link pointing at ``/etc`` or at another user's workspace would otherwise
    pull foreign filenames into a listing — and, via ``grep``, foreign file
    CONTENTS — past the containment check ``resolve_in_workspace`` does for
    explicit paths.
    """
    try:
        resolved = path.resolve()
    except OSError:
        return False
    root_res = root.resolve()
    return resolved == root_res or root_res in resolved.parents


def _visible(root: Path, entry: Path) -> bool:
    """Skip an entry only when it is a symlink escaping the workspace."""
    if not entry.is_symlink():
        return True
    return _stays_inside(root, entry)


# ── read ────────────────────────────────────────────────────────────────────
def read_text_file(user_id: str, rel_path: str, offset: int = 1, limit: int = 2000):
    abs_path = resolve_in_workspace(user_id, rel_path)
    if not abs_path.is_file():
        raise FileNotFoundError("not found (not a file)")
    size = abs_path.stat().st_size
    if size > MAX_READ_BYTES:
        with abs_path.open("rb") as fh:
            data = fh.read(MAX_READ_BYTES)
        if b"\x00" in data:
            return {"path": rel_path, "size": size, "totalLines": -1, "startLine": 1,
                    "content": "", "truncated": True, "notice": "二进制文件，未读取"}
        text = data.decode("utf8", "replace")
        return _page(rel_path, text, size, offset, limit, True)
    data = abs_path.read_bytes()
    if b"\x00" in data:
        return {"path": rel_path, "size": size, "totalLines": -1, "startLine": 1,
                "content": "", "truncated": False, "notice": "二进制文件，未读取"}
    return _page(rel_path, data.decode("utf8", "replace"), size, offset, limit, False)


def _page(rel_path, text, size, offset, limit, is_head):
    lines = text.split("\n")
    total = len(lines)
    start = max(1, offset)
    # A big file is only read up to MAX_READ_BYTES, so `offset` can ask for a
    # line BEYOND that window. Paging there used to return an empty body with
    # no explanation (start > total -> an empty slice, truncated=False), which
    # the model read as "the file is empty" — say so instead.
    if is_head and start > total:
        return {"path": rel_path, "size": size, "totalLines": total, "startLine": start,
                "content": "", "truncated": True,
                "notice": (f"文件超过单次读取上限，仅读取了前 {total} 行；"
                           f"offset={start} 超出该范围。更大的文件请用 exec（sed/awk）处理。")}
    end = min(total, start + limit - 1)
    numbered = "\n".join(f"{start + i}| {l}" for i, l in enumerate(lines[start - 1:end]))
    truncated = end < total
    notice = None
    if truncated:
        notice = f"已显示第 {start}–{end} 行，共 {total} 行"
        if is_head:
            notice += "（文件超过单次读取上限，只读取了前若干行）"
    return {"path": rel_path, "size": size, "totalLines": total, "startLine": start,
            "content": numbered, "truncated": truncated, "notice": notice}


def list_workspace_dir(user_id: str, rel_path: str, max_entries: int = 200) -> list[dict]:
    """Recursively list a workspace directory (SKIP_DIRS pruned, capped).

    Returns [{"rel": <posix path relative to the workspace root>, "size": int|None,
    "is_dir": bool}] in depth-first order. Raises FileNotFoundError when the
    path is not a directory.
    """
    root = workspace_root(user_id)
    abs_dir = resolve_in_workspace(user_id, rel_path)
    if not abs_dir.is_dir():
        raise FileNotFoundError("not found (not a directory)")
    out: list[dict] = []

    def walk(d: Path) -> None:
        try:
            entries = sorted(d.iterdir(), key=lambda e: e.name)
        except OSError:
            return
        for e in entries:
            if len(out) >= max_entries:
                return
            if not _visible(root, e):
                continue
            if e.is_dir():
                if e.name in SKIP_DIRS:
                    continue
                out.append({"rel": to_rel_path(root, e), "size": None, "is_dir": True})
                walk(e)
            elif e.is_file():
                try:
                    size = e.stat().st_size
                except OSError:
                    size = 0
                out.append({"rel": to_rel_path(root, e), "size": size, "is_dir": False})

    walk(abs_dir)
    return out


def list_workspace_rel_paths(user_id: str, max_entries: int = 2000) -> list[str]:
    """Recursively list ALL workspace-relative paths (files AND directories).

    SKIP_DIRS pruned, capped in depth-first order. Feeds the @-reference
    resolver, which must match paths that contain spaces against the real
    tree instead of a character-class regex.
    """
    root = workspace_root(user_id)
    out: list[str] = []

    def walk(d: Path, rel: str) -> None:
        if len(out) >= max_entries:
            return
        try:
            entries = sorted(d.iterdir(), key=lambda e: e.name)
        except OSError:
            return
        for e in entries:
            if len(out) >= max_entries:
                return
            if not _visible(root, e):
                continue
            r = f"{rel}/{e.name}" if rel else e.name
            if e.is_dir():
                if e.name in SKIP_DIRS:
                    continue
                out.append(r)
                walk(e, r)
            else:
                out.append(r)

    try:
        if root.is_dir():
            walk(root, "")
    except OSError:
        pass
    return out


def write_text_file(user_id: str, rel_path: str, content: str):
    data = content.encode("utf8")
    nbytes = len(data)
    if nbytes > MAX_WRITE_BYTES:
        raise ValueError(f"content too large ({nbytes} bytes > {MAX_WRITE_BYTES})")
    row = artifacts.write_with_id(user_id, rel_path, data, "write")
    return {**delivery_metadata(rel_path, row), "bytes": nbytes}


def delivery_metadata(path: str, row: dict | None) -> dict:
    if row:
        return {"path": row["path"], "version": row["version"], "artifactId": row["id"]}
    result = {"path": path}
    if Path(path).parts[:1] == (config.WS_TMP_DIRNAME,):
        result["temporaryDays"] = config.WS_TMP_MAX_AGE_S // 86400
    return result


def preview_edit(user_id, rel_path, old_string, new_string, replace_all):
    abs_path = resolve_in_workspace(user_id, rel_path)
    if not abs_path.is_file():
        raise FileNotFoundError("not found (not a file)")
    if abs_path.stat().st_size > MAX_READ_BYTES:
        raise ValueError("file too large to edit via this tool")
    if not old_string:
        raise ValueError("old_string is empty")
    if old_string == new_string:
        raise ValueError("old_string and new_string are identical")
    original = abs_path.read_bytes()
    text = original.decode("utf8")
    count = text.count(old_string)
    if count == 0:
        raise ValueError("old_string not found in file (check exact whitespace)")
    if not replace_all and count > 1:
        raise ValueError(f"old_string appears {count} times; add surrounding context to make it unique, or set replace_all=true")
    nxt = text.replace(old_string, new_string) if replace_all else text.replace(old_string, new_string, 1)
    return nxt, original, count


def edit_text_file(user_id, rel_path, old_string, new_string, replace_all=False, *, validate=None):
    nxt, original, count = preview_edit(user_id, rel_path, old_string, new_string, replace_all)
    if validate:
        validate(nxt)
    row = artifacts.write_with_id(user_id, rel_path, nxt.encode("utf8"), "edit", expected=original)
    return {**delivery_metadata(rel_path, row), "replacements": count if replace_all else 1}


def _glob_to_regex(pattern: str) -> re.Pattern:
    p = pattern.replace("\\", "/")
    out = []
    i = 0
    while i < len(p):
        c = p[i]
        if c == "*":
            if i + 1 < len(p) and p[i + 1] == "*":
                if i + 2 < len(p) and p[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 2
                else:
                    out.append(".*")
                    i += 1
            else:
                out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        elif c == "/":
            out.append("/")
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("^" + "".join(out))


def _walk_files(root: Path, limit=WALK_LIMIT):
    out = []
    truncated = False

    def recurse(rel_dir: str, depth: int):
        nonlocal truncated
        if len(out) >= limit:
            truncated = True
            return
        if depth > 16:
            return
        try:
            entries = sorted((root / rel_dir).iterdir() if rel_dir else root.iterdir(),
                             key=lambda e: e.name)
        except OSError:
            return
        for e in entries:
            if len(out) >= limit:
                truncated = True
                return
            if not _visible(root, e):
                continue
            rel = f"{rel_dir}/{e.name}" if rel_dir else e.name
            if e.is_dir():
                if e.name in SKIP_DIRS:
                    continue
                recurse(rel, depth + 1)
            elif e.is_file():
                out.append(rel)

    recurse("", 0)
    return out, truncated


def glob_files(user_id, pattern):
    root = workspace_root(user_id)
    root.mkdir(parents=True, exist_ok=True)
    rx = _glob_to_regex(pattern)
    all_files, truncated = _walk_files(root)
    files = sorted(p for p in all_files if rx.match(p))
    return {"pattern": pattern, "count": len(files), "truncated": truncated,
            "files": files[:MAX_GLOB_RESULTS]}


def grep_files(user_id, pattern, dir=None, include=None, case_sensitive=True, max_matches=None):
    root = workspace_root(user_id)
    root.mkdir(parents=True, exist_ok=True)
    flags = 0 if case_sensitive else re.IGNORECASE
    try:
        rx = re.compile(pattern, flags)
    except re.error as e:
        raise ValueError(f"invalid regex: {e}")
    include_rx = _glob_to_regex(include) if include else None
    cap = max(1, min(max_matches or MAX_GREP_MATCHES, MAX_GREP_MATCHES))
    # `dir` narrows the search to one subdirectory — walking the whole
    # workspace instead made a scoped grep slow AND returned matches from
    # directories the caller explicitly excluded.
    scan_root = resolve_in_workspace(user_id, dir) if (dir or "").strip() else root
    if not scan_root.is_dir():
        raise FileNotFoundError("not found (not a directory)")
    all_files, walk_trunc = _walk_files(scan_root)
    matches = []
    file_trunc = False
    for sub in all_files:
        if len(matches) >= cap:
            file_trunc = True
            break
        # Reported (and glob-filtered) as a WORKSPACE-relative path, whatever
        # subdirectory the scan started from.
        abs_path = scan_root / sub
        try:
            rel = to_rel_path(root, abs_path)
        except ValueError:
            continue
        if include_rx and not include_rx.match(rel):
            continue
        try:
            st = abs_path.stat()
        except OSError:
            continue
        if st.st_size > MAX_READ_BYTES:
            continue
        data = abs_path.read_bytes()
        if b"\x00" in data:
            continue
        for i, line in enumerate(data.decode("utf8", "replace").split("\n")):
            if len(matches) >= cap:
                file_trunc = True
                break
            if rx.search(line):
                matches.append({"file": rel, "line": i + 1, "text": line.strip()[:MAX_LINE_LEN]})
    return {"pattern": pattern, "count": len(matches),
            "truncated": walk_trunc or file_trunc, "matches": matches}
