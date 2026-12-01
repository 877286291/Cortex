"""Personalized "你想做什么？" starter prompts for the new-chat page.

Three personalization signals, in priority order:

- ``recent``    — the user's own recent messages from ``conversations.jsonl``
                  ("接着上次的话题继续：…")
- ``workspace`` — recently touched text files in the user's workspace
                  ("帮我看看 `notes/x.md` …", with a special case for TODO.md)
- ``habit``     — a time-of-day / day-of-week ritual (server clock in the
                  user-facing timezone, ``config.USER_TZ`` — the container
                  itself runs UTC)

Leftover grid slots are filled from a static pool (mirroring the frontend
fallback) so a brand-new user sees the same six prompts as before.

Deterministic and cheap by design: no LLM call, safe to run on every page
load. Everything degrades to the static pool if any source is missing.
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import config, stores
from .workspace_sandbox import WorkspaceError, host_dir, sanitize_user_id

LIMIT = 6

# Static pool — must stay in sync with the frontend SUGGESTED_PROMPTS
# (frontend/src/data/chat.ts), which is the loading/error fallback for the
# same grid.
GENERIC_PROMPTS: list[str] = [
    "把本周的产品与设计进展总结成一份可直接发给团队的周报。",
    "把一份粗略的产品简报变成带负责人和截止日期的上线检查清单。",
    "在工作区里跑一下 `ls -la`，然后告诉我有哪些文件。",
    "搜索一下 Rust 2024 相比 2021 的主要变化，整理成要点。",
    "起草一份每周 1:1 议程，聚焦阻碍问题和增长目标。",
    "对比三种定价模型，为按用量计费的 SaaS 推荐一种。",
]

# Files that are system-managed (never suggested) — everything else text-like
# in the workspace is a candidate.
_SKIP_FILENAMES = {"conversations.jsonl", "USER.md"}
_TEXT_EXTS = {
    ".md", ".markdown", ".txt", ".rst",
    ".json", ".jsonl", ".csv", ".tsv", ".yml", ".yaml", ".toml", ".ini",
    ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".hpp", ".sh",
    ".html", ".css", ".scss", ".xml", ".sql", ".ipynb",
}
_MAX_FILE_BYTES = 1_000_000
_MAX_DIR_DEPTH = 3


def _user_tz() -> ZoneInfo | timezone:
    try:
        return ZoneInfo(config.USER_TZ)
    except Exception:
        # Unknown zone name (e.g. bad CORTEX_USER_TZ) — fall back to UTC+8.
        return timezone(timedelta(hours=8))


# ── recent conversations ────────────────────────────────────────────────────

def _clean_topic(text: str) -> str | None:
    """Turn one raw user message into a short quotable topic, or None."""
    t = " ".join(text.split())
    t = t.rstrip("？?。！!：:，, ")
    if len(t) < 8 or len(t) > 200:
        return None
    return t[:48] + ("…" if len(t) > 48 else "")


_RECENT_TEMPLATES = (
    "接着上次的话题继续深入：{topic}",
    "之前聊过「{topic}」，帮我再展开讲讲。",
)


def _recent_topics(user_id: str, max_topics: int = 2) -> list[str]:
    """The newest user messages, deduped by leading prefix, as clean topics."""
    topics: list[str] = []
    for raw in stores.recent_user_texts(user_id):
        topic = _clean_topic(raw)
        if topic is None:
            continue
        head = topic[:12]
        if any(head == t[:12] for t in topics):
            continue
        topics.append(topic)
        if len(topics) >= max_topics:
            break
    return topics


# ── workspace files ─────────────────────────────────────────────────────────

def _recent_files(user_id: str, limit: int = 2) -> list[str]:
    """Recently modified text files in the workspace, newest first (rel paths)."""
    try:
        root = host_dir(sanitize_user_id(user_id))
    except WorkspaceError:
        return []
    if not root.is_dir():
        return []
    candidates: list[tuple[float, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = Path(dirpath).relative_to(root)
        depth = 0 if str(rel_dir) == "." else len(rel_dir.parts)
        if depth >= _MAX_DIR_DEPTH:
            dirnames[:] = []
            continue
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for name in filenames:
            if name.startswith(".") or name in _SKIP_FILENAMES:
                continue
            if Path(name).suffix.lower() not in _TEXT_EXTS:
                continue
            fp = Path(dirpath) / name
            try:
                st = fp.stat()
            except OSError:
                continue
            if st.st_size > _MAX_FILE_BYTES:
                continue
            candidates.append((st.st_mtime, fp.relative_to(root).as_posix()))
    candidates.sort(key=lambda c: c[0], reverse=True)
    return [rel for _, rel in candidates[:limit]]


def _file_suggestion(rel: str) -> str:
    if rel == "TODO.md":
        return "对照 TODO.md 复盘已完成和未完成的事项，并建议下一步。"
    return f"帮我看看 `{rel}` 的内容，总结要点并指出可以改进的地方。"


# ── time-of-day habit ───────────────────────────────────────────────────────

def _habit_text(now: datetime | None = None) -> str:
    now = now or datetime.now(_user_tz())
    hour = now.hour
    weekday = now.weekday()  # 0 = Monday
    if hour < 6:
        return "讲一个最近有趣的开源项目或编程冷知识给我听。"
    if weekday >= 5:  # weekend
        if hour < 12:
            return "搜索一个你感兴趣的技术话题的最新进展，给我一份 5 分钟简报。"
        return "帮我规划一下下周：列出值得做的事，并估算每件事的投入时间。"
    if hour < 12:  # weekday morning
        if weekday == 0:
            return "制定本周工作计划，拆成每天的任务并标出优先级。"
        return "列出今天最重要的 3 件事，帮我排个优先级。"
    if hour < 18:  # weekday afternoon
        if weekday == 0:
            return "复盘一下上周的进展，并整理出本周的待办清单。"
        return "把最近的进展整理成一份简短周报，突出成果、风险和待办。"
    return "复盘今天做过的事，列出明天需要跟进的几件事。"


# ── assembly ────────────────────────────────────────────────────────────────

def build_suggestions(user_id: str, limit: int = LIMIT) -> list[dict]:
    """Personalized starter prompts: [{id, kind, text}], at most ``limit``.

    Kind order: recent → workspace → habit → generic (filler).
    """
    now = datetime.now(_user_tz())
    out: list[dict] = []
    seen: set[str] = set()

    def add(kind: str, text: str) -> None:
        if len(out) >= limit:
            return
        key = " ".join(text.split()).lower()
        if not text or key in seen:
            return
        seen.add(key)
        out.append({"id": f"{kind}-{len(out)}", "kind": kind, "text": text})

    # 1) continue the user's recent conversations
    for i, topic in enumerate(_recent_topics(user_id)):
        add("recent", _RECENT_TEMPLATES[i % len(_RECENT_TEMPLATES)].format(topic=topic))

    # 2) recently touched workspace files — but skip a file that a card
    # already added points at: the user's last message often IS this very
    # suggestion clicked last time, so the recent-topic card and the
    # workspace card would otherwise say the same thing.
    for rel in _recent_files(user_id):
        stem = Path(rel).name
        if any(stem in item["text"] for item in out):
            continue
        add("workspace", _file_suggestion(rel))

    # 3) time-of-day ritual
    add("habit", _habit_text(now))

    # 4) static fillers, rotated by day-of-month so the grid isn't static
    n = len(GENERIC_PROMPTS)
    for i in range(n):
        add("generic", GENERIC_PROMPTS[(now.day + i) % n])

    return out
