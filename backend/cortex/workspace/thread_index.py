"""Rebuild the personal sidebar after retiring the shared browser cache."""
import json
import os
import re
import stat

from .. import stores


def recent_threads(uid: str, max_bytes: int = 8 * 1024 * 1024) -> list[dict]:
    """Read a bounded tail once, keeping the newest 200 personal conversations."""
    try:
        fd = os.open(stores._conv_path(uid), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return []
    with os.fdopen(fd, "rb") as log:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return []
        start = max(0, info.st_size - max_bytes)
        log.seek(start)
        lines = log.read(max_bytes).split(b"\n")
    if start:
        lines = lines[1:]  # skip the partial record

    recent = {}
    for raw in reversed(lines):
        try:
            row = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if not isinstance(row, dict) or row.get("role") not in ("user", "assistant"):
            continue
        tid, text, timestamp = row.get("threadId"), row.get("text"), row.get("t")
        if not isinstance(tid, str) or not re.fullmatch(r"t-[A-Za-z0-9_-]{1,128}", tid):
            continue
        if not isinstance(text, str) or not isinstance(timestamp, int):
            continue
        if len(recent) >= 200 and tid not in recent:
            continue
        meta = recent.setdefault(tid, dict(id=tid, updatedAt=timestamp, title="新对话", preview=""))
        snippet = " ".join(text[:512].split())
        if row["role"] == "user" and snippet:
            meta["title"] = snippet[:30]
        elif row["role"] == "assistant" and not meta["preview"]:
            meta["preview"] = snippet[:80]
    return list(recent.values())
