"""Per-user persistent stores backed by files in the workspace home.

Ports of src/workspace/{todo-store,user-profile,conversation-store}.ts. The
files (TODO.md / USER.md / conversations.jsonl) live in the bind-mounted home so
they are visible, human-editable, and survive container rebuilds.
"""
from __future__ import annotations

from collections import OrderedDict
import json
import os
import re
import time
from pathlib import Path

import threading
from functools import wraps

from . import config
from .workspace_sandbox import WorkspaceError, sanitize_user_id


def _atomic_write_text(path: Path, text: str) -> None:
    """Write ``text`` to ``path`` atomically (same-dir temp file + ``os.replace``).

    ``Path.write_text`` TRUNCATES and then writes, so a crash in between (OOM,
    container kill, power loss) leaves the file half-written — and for
    conversations.jsonl / USER.md / TODO.md that is the user's whole history.
    ``os.replace`` is atomic on POSIX, so a reader always sees either the old
    or the new complete file. The temp name carries the thread id: two threads
    rewriting different files never collide, and the same thread reusing the
    name is fine because each write finishes before the next starts.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{threading.get_ident()}")
    try:
        with open(tmp, "w", encoding="utf8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise

# ── TODO list (TODO.md) ─────────────────────────────────────────────────────
_TODO_FILE = "TODO.md"
TODO_MAX_ITEMS = 20
TODO_MAX_ITEM_LEN = 200
_STATUS_MARK = {"pending": " ", "in_progress": "/", "done": "x"}


def _todo_path(user_id: str) -> Path:
    return config.WORKSPACE_BASE / sanitize_user_id(user_id) / _TODO_FILE


def _todo_header() -> str:
    return ("# 当前任务 TODO\n\n"
            "> 该文件由 Cortex 自动维护：把复杂任务拆成的步骤清单，随执行勾选更新。\n"
            "> 可直接手工编辑：保持 \"- [ ] / - [/] / - [x]\" 行格式即可被识别。\n\n")


def parse_todos(text: str) -> list[dict]:
    out = []
    for line in text.split("\n"):
        m = re.match(r"^-\s*\[( |\/|x|X)\]\s*(.+?)\s*$", line)
        if not m:
            continue
        mark, item = m.group(1), m.group(2).strip()
        status = "done" if mark in "xX" else ("in_progress" if mark == "/" else "pending")
        out.append({"text": item, "status": status})
    return out


def render_todos(todos: list[dict]) -> str:
    lines = [f"- [{_STATUS_MARK[t['status']]}] {t['text']}" for t in todos]
    return _todo_header() + ("\n".join(lines) + "\n" if lines else "")


def read_todos(user_id: str) -> list[dict]:
    p = _todo_path(user_id)
    try:
        return parse_todos(p.read_text(encoding="utf8"))
    except FileNotFoundError:
        return []


def write_todos(user_id: str, todos: list[dict]) -> Path:
    p = _todo_path(user_id)
    _atomic_write_text(p, render_todos(todos))
    return p


def _assert_item_len(t: str) -> str:
    s = (t or "").strip()
    if not s:
        raise ValueError("步骤不能为空")
    if "\n" in s or "\r" in s:
        raise ValueError("每个步骤仅限一行")
    if len(s) > TODO_MAX_ITEM_LEN:
        raise ValueError(f"步骤过长（>{TODO_MAX_ITEM_LEN} 字），请拆分")
    return s


def _apply_updates(todos: list[dict], updates: list[dict]) -> None:
    """Validate the entire batch in memory before committing TODO.md once."""
    seen = set()
    for change in updates:
        index = change["index"]
        if not 1 <= index <= len(todos):
            raise ValueError(f"没有第 {index} 步（当前共 {len(todos)} 步，index 从 1 开始）")
        if index in seen:
            raise ValueError(f"第 {index} 步重复，请合并修改")
        seen.add(index)
        text, status = change.get("text"), change.get("status")
        if text is None and status is None:
            raise ValueError("update needs status or text")
        if text is not None:
            todos[index - 1]["text"] = _assert_item_len(text)
        if status is not None:
            if status not in _STATUS_MARK:
                raise ValueError(f"无效状态 {status}")
            todos[index - 1]["status"] = status


def create_todos(user_id: str, items: list[str], *, updates: list[dict] | None = None) -> list[dict]:
    if not items:
        raise ValueError("create 至少需要 1 个步骤")
    if len(items) > TODO_MAX_ITEMS:
        raise ValueError(f"最多 {TODO_MAX_ITEMS} 个步骤")
    todos = [{"text": _assert_item_len(t), "status": "pending"} for t in items]
    todos[0]["status"] = "in_progress"
    _apply_updates(todos, updates or [])
    write_todos(user_id, todos)
    return todos


def add_todo(user_id: str, text: str) -> list[dict]:
    todos = read_todos(user_id)
    if len(todos) >= TODO_MAX_ITEMS:
        raise ValueError(f"最多 {TODO_MAX_ITEMS} 个步骤")
    todos.append({"text": _assert_item_len(text), "status": "pending"})
    write_todos(user_id, todos)
    return todos


def update_todos(user_id: str, updates: list[dict]) -> list[dict]:
    if not updates:
        raise ValueError("至少需要一项修改")
    todos = read_todos(user_id)
    _apply_updates(todos, updates)
    write_todos(user_id, todos)
    return todos


def remove_todo(user_id: str, index: int) -> list[dict]:
    todos = read_todos(user_id)
    i = index - 1
    if i < 0 or i >= len(todos):
        raise ValueError(f"没有第 {index} 步（当前共 {len(todos)} 步，index 从 1 开始）")
    todos.pop(i)
    write_todos(user_id, todos)
    return todos


# ── User profile (USER.md) ──────────────────────────────────────────────────
_PROFILE_FILE = "USER.md"
PROFILE_MAX_KEY = 20
PROFILE_MAX_VALUE = 200
PROFILE_MAX_BYTES = 64 * 1024
_ROW_RE = re.compile(r"^\|\s*([^|]+?)\s*\|\s*((?:\\\||[^|])+?)\s*\|\s*$")


def _profile_path(user_id: str) -> Path:
    return config.WORKSPACE_BASE / sanitize_user_id(user_id) / _PROFILE_FILE


def _profile_header() -> str:
    return ("# 用户画像\n\n"
            "> 该文件由 Cortex 自动维护：记录用户告诉过我的长期信息（位置、语言、称呼、偏好等），跨会话保留。\n"
            "> 可直接手工编辑：表格之外的内容会被保留，表格内的 | key | value | 行可增删改。\n\n"
            "| 项目 | 内容 |\n| --- | --- |\n")


def parse_facts(text: str) -> list[dict]:
    out = []
    for line in text.split("\n"):
        m = _ROW_RE.match(line)
        if not m:
            continue
        k, v = m.group(1).strip(), m.group(2).strip()
        if not k or k == "项目" or re.fullmatch(r"-+", k):
            continue
        out.append({"key": k, "value": v.replace("\\|", "|")})
    return out


def read_profile(user_id: str):
    p = _profile_path(user_id)
    try:
        st = p.stat()
        if st.st_size > PROFILE_MAX_BYTES:
            raise ValueError(f"USER.md 过大（>{PROFILE_MAX_BYTES} 字节），暂不自动修改")
        text = p.read_text(encoding="utf8")
        return {"path": str(p), "exists": True, "content": text, "facts": parse_facts(text)}
    except FileNotFoundError:
        return {"path": str(p), "exists": False, "content": _profile_header(), "facts": []}


def _is_row(line: str) -> bool:
    return bool(_ROW_RE.match(line))


def _foreign_lines(content: str, exists: bool) -> list[str]:
    if not exists:
        return []
    head = _profile_header()
    body = content[len(head):] if content.startswith(head) else content
    lines = [l for l in body.split("\n") if not _is_row(l)]
    while lines and lines[0].strip() == "":
        lines.pop(0)
    while lines and lines[-1].strip() == "":
        lines.pop()
    return lines


def _render(facts, foreign) -> str:
    rows = "\n".join("| {} | {} |".format(f["key"], f["value"].replace("|", "\\|")) for f in facts)
    out = _profile_header() + (rows + "\n" if rows else "")
    if foreign:
        out += "\n".join(foreign) + "\n"
    return out


def _assert_fact_key(key: str) -> str:
    k = (key or "").strip()
    if not k or len(k) > PROFILE_MAX_KEY or not re.fullmatch(r"[\u4e00-\u9fa5a-zA-Z0-9_\-]+", k):
        raise ValueError(f"key 需为 1-{PROFILE_MAX_KEY} 位字母/数字/中文（如：位置、语言、偏好）")
    return k


# A delayed extraction must never undo a more recent correction or deletion.
# Only in-flight extractions need a fence. USER.md remains the single durable store.
_profile_lock = threading.RLock()
_profile_edits = {}
_ALIASES = {"昵称": "称呼", "叫法": "称呼", "回复语言": "语言", "回答语言": "语言",
            "所在城市": "居住地", "居住城市": "居住地", "居住地点": "居住地"}


def fact_key(key):
    return _ALIASES.get(key, key)


def _profile_mutation(fn):
    @wraps(fn)
    def guarded(user_id, key, *args, observed_at=None, **kwargs):
        with _profile_lock:
            canonical = fact_key(_assert_fact_key(key))
            stamp = (user_id, canonical)
            now = time.monotonic()
            if observed_at is not None and (now - observed_at > 90 or _profile_edits.get(stamp, 0) > observed_at):
                return {"key": canonical, "changed": False}
            result = fn(user_id, canonical, *args, **kwargs)
            _profile_edits[stamp] = now if observed_at is None else observed_at
            if len(_profile_edits) > 512:
                for item, ts in list(_profile_edits.items()):
                    if now - ts > 90:
                        _profile_edits.pop(item)
            return result
    return guarded


@_profile_mutation
def save_fact(user_id: str, key: str, value: str, replace: bool = True) -> dict:
    k = _assert_fact_key(key)
    v = (value or "").strip()
    if not v:
        raise ValueError("value 不能为空")
    if len(v) > PROFILE_MAX_VALUE:
        raise ValueError(f"value 过长（>{PROFILE_MAX_VALUE} 字）")
    cur = read_profile(user_id)
    existing = next((f for f in cur["facts"] if fact_key(f["key"]) == k), None)
    if existing and existing["value"] == v:
        return {"key": k, "value": v, "changed": False, "content": cur["content"]}
    if existing and not replace:
        return {"key": k, "value": existing["value"], "changed": False, "content": cur["content"]}
    foreign = _foreign_lines(cur["content"], cur["exists"])
    facts = [f for f in cur["facts"] if fact_key(f["key"]) != k]
    row = {"key": k, "value": v.replace("\n", " ").replace("\r", " ")}
    if existing:
        facts.insert(0, row)
    else:
        facts.append(row)
    content = _render(facts, foreign)
    if len(content.encode()) > PROFILE_MAX_BYTES:
        raise ValueError("长期记忆已满，请先整理 USER.md")
    _atomic_write_text(_profile_path(user_id), content)
    return {"key": k, "value": v, "changed": True, "content": content}


@_profile_mutation
def delete_fact(user_id: str, key: str) -> dict:
    k = _assert_fact_key(key)
    cur = read_profile(user_id)
    if not any(fact_key(f["key"]) == k for f in cur["facts"]):
        return {"key": k, "changed": False, "content": cur["content"]}
    foreign = _foreign_lines(cur["content"], cur["exists"])
    facts = [f for f in cur["facts"] if fact_key(f["key"]) != k]
    content = _render(facts, foreign)
    _atomic_write_text(_profile_path(user_id), content)
    return {"key": k, "changed": True, "content": content}


def read_facts_sync(user_id: str) -> list[dict]:
    try:
        p = _profile_path(user_id)
        if p.stat().st_size > PROFILE_MAX_BYTES:
            return []
        return parse_facts(p.read_text(encoding="utf8"))
    except Exception:
        return []


def recall_facts(user_id, query="", *, budget=1200):
    """Prioritize direct key matches, then stable preferences and topical overlap."""
    query = query.casefold()[:4000]
    if re.search(r"不要(?:使用|参考|调用)(?:长期)?记忆|忽略(?:我的)?(?:长期)?记忆|without memory", query):
        return []
    terms = set(re.findall(r"(?=([\u4e00-\u9fff]{2}))", query[:600]))
    terms.update(re.findall(r"[a-z0-9_-]{2,}", query[:600]))

    def score(item):
        key = fact_key(item["key"]).casefold()
        text = (key + " " + item["value"]).casefold()
        return (key in query, key in {"称呼", "时区", "语言", "偏好", "回复风格"},
                sum(term in text for term in terms))
    result = []
    for fact in sorted(read_facts_sync(user_id), key=score, reverse=True):
        size = len(fact["key"]) + len(fact["value"]) + 2
        if size <= budget:
            budget -= size
            result.append(fact)
        if len(result) >= 16:
            break
    return result


# ── Conversation history (conversations.jsonl) ──────────────────────────────
# No truncation caps: text and reasoning are persisted in full. The durable
# record is the agent/connect replay source after a restart, so any cap here
# silently degraded replayed conversations (long replies cut mid-sentence,
# thinking blocks cut at a fixed length).
_CONV_FILE = "conversations.jsonl"
CONV_MAX_RESULT_BYTES = 1024 * 1024

# A repeated delivery of the same message is one turn. Distinct questions
# often have exactly the same text (e.g. "继续").
_dedupe: OrderedDict[tuple[Path, str, str], None] = OrderedDict()


def _conv_path(user_id: str) -> Path:
    return config.WORKSPACE_BASE / sanitize_user_id(user_id) / _CONV_FILE


# Per-user locks serializing the conversation file's read-modify-write paths
# (record / delete_thread / clear_threads). The file is append-only, so a lone
# append is safe, but delete/clear rewrite the WHOLE file — without the lock a
# concurrent turn being recorded during the rewrite window would be lost.
_conv_locks: dict[str, threading.Lock] = {}


def _conv_lock(user_id: str) -> threading.Lock:
    try:
        key = sanitize_user_id(user_id)
    except WorkspaceError:
        key = (user_id or "").strip().lower()
    return _conv_locks.setdefault(key, threading.Lock())


def _forget_deliveries(path: Path, thread_id: str | None = None) -> None:
    for key in list(_dedupe):
        if key[0] == path and (thread_id is None or key[1] == thread_id):
            _dedupe.pop(key, None)


def _clamp(s: str) -> str:
    # Keep interior whitespace/newlines: the durable text doubles as the
    # agent/connect replay source after a restart, and markdown (tables,
    # code blocks) renders correctly only with its line structure intact.
    return (s or "").strip()


def same_question(old_text, old_id, text, message_id, number, earlier_questions) -> bool:
    if not text or old_text != text:
        return False
    if old_id and message_id:
        return old_id == message_id
    # With no ID, a repeated prompt following an earlier answer is ambiguous.
    # If the caller has more questions than we do, this one is still missing.
    if number <= 1:
        return True
    return any(i >= number - 1 for i, _ in enumerate(earlier_questions, 1))


_REPLAY_LIMIT = 400


def _thread_rows(rows, thread_id):
    for i in range(len(rows) - 1, -1, -1):
        try:
            old = json.loads(rows[i])
        except json.JSONDecodeError:
            continue
        if isinstance(old, dict) and old.get("threadId") == thread_id:
            yield i, old


def record_conversation(user_id: str, thread_id=None, user_text=None, assistant_text=None,
                        reasoning=None, reasoning_started_at=None, reasoning_ended_at=None,
                        reasoning_segments=None, *, replace=False, deliveries=None,
                        message_id=None, question_number=1, used_tools=None, regenerate_before=None,
                        acceptance_result=None) -> None:
    user_text = _clamp(user_text or "")
    assistant_text = _clamp(assistant_text or "")
    reasoning = (reasoning or "").strip()
    if not user_text and not assistant_text and not reasoning and not deliveries:
        return
    p = _conv_path(user_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    t = int(time.time() * 1000)
    lines = []
    question = {"t": t, "threadId": thread_id, "role": "user", "text": user_text}
    if message_id:
        question["messageId"] = message_id
    if assistant_text or reasoning or deliveries:
        rec = {"t": t + 1, "threadId": thread_id, "role": "assistant", "text": assistant_text}
        # Persisted reasoning + wall-clock bounds (epoch ms) let agent/connect
        # replay restore the thinking block with its real duration after a
        # backend restart (the in-memory frame buffer is gone then).
        if reasoning:
            rec["reasoning"] = reasoning
        if reasoning_started_at:
            rec["reasoningStartedAt"] = int(reasoning_started_at)
        if reasoning_ended_at:
            rec["reasoningEndedAt"] = int(reasoning_ended_at)
        # Per-turn reasoning blocks: agent/connect replay (after a restart)
        # rebuilds one REASONING block per model turn, so the client shows
        # one thinking card per round instead of one crammed blob.
        if reasoning_segments:
            rec["reasoningSegments"] = reasoning_segments
        if acceptance_result:
            rec["acceptance"] = acceptance_result
        if used_tools:
            rec["usedTools"] = sorted(used_tools)
        if deliveries:
            rec["deliveries"] = deliveries
        lines.append(json.dumps(rec, ensure_ascii=False))
    key = (p, thread_id, message_id) if thread_id and user_text and message_id else None
    with _conv_lock(user_id):
        if key and not replace and key in _dedupe:
            return
        if replace:
            if not lines:
                return
            # A failed first attempt has no durable turn. Never replace
            # an unrelated earlier answer when retrying that question.
            rows = p.read_text(encoding="utf8").split("\n") if p.exists() else []
            if regenerate_before is not None:
                # Match the selected question, never fall back to appending or
                # replacing the last reply. Legacy replay IDs count JSONL turns
                # within the same 400-row window as thread_turns.
                thread = list(_thread_rows(rows, thread_id))
                window = min(len(thread), _REPLAY_LIMIT)
                following = None
                for pos, (idx, old) in enumerate(thread):
                    if old.get("role") != "user":
                        continue
                    mid = old.get("messageId") or f"hist-{window - pos}"
                    if mid == regenerate_before:
                        following = idx
                    if mid != message_id:
                        continue
                    if old.get("text") != user_text:
                        raise ValueError("历史消息内容已变化")
                    if pos and thread[pos - 1][1].get("role") == "assistant":
                        rows[thread[pos - 1][0]] = lines[-1]
                    else:
                        rows.insert(idx + 1, lines[-1])
                    _atomic_write_text(p, "\n".join(rows).rstrip("\n") + "\n")
                    return
                # Failed runs can exist only in the frame cache. The bridge
                # validated their position against the next question.
                if following is not None:
                    rows[following:following] = [json.dumps(question, ensure_ascii=False), lines[-1]]
                    _atomic_write_text(p, "\n".join(rows).rstrip("\n") + "\n")
                    return
                raise ValueError("找不到要重新生成的历史消息")
            answer = None
            history = _thread_rows(rows, thread_id)
            for i, old in history:
                if old.get("role") == "assistant" and answer is None:
                    answer = i
                if old.get("role") == "user":
                    earlier = (row for _, row in history if row.get("role") == "user")
                    if same_question(old.get("text"), old.get("messageId"), user_text,
                                     message_id, question_number, earlier):
                        if answer is not None:
                            if message_id and not old.get("messageId"):
                                rows[i] = json.dumps({**old, "messageId": message_id}, ensure_ascii=False)
                            rows[answer] = lines[-1]
                            _atomic_write_text(p, "\n".join(rows).rstrip("\n") + "\n")
                            return
                        user_text = ""  # Question already recorded, just append its answer.
                    break
        if user_text:
            lines.insert(0, json.dumps(question, ensure_ascii=False))
        with p.open("a", encoding="utf8") as f:
            f.write("\n".join(lines) + "\n")
        if key:
            _dedupe[key] = None
            if len(_dedupe) > 2000:
                _dedupe.popitem(last=False)


def thread_turns(user_id: str, thread_id: str, limit: int = _REPLAY_LIMIT) -> list[dict]:
    """Recorded user/assistant turns for one thread, in time order.

    Used by ``agent/connect`` to replay a thread's history after the in-memory
    frame buffer is gone (e.g. after a container restart) — the durable source
    of truth is this JSONL, so the sidebar's conversation list never goes empty.

    Records are appended chronologically and only the LAST ``limit`` turns are
    ever returned, so the scan walks the file from the TAIL in 1MB chunks and
    stops as soon as enough matching turns are collected: replaying a hot
    thread thousands of times no longer re-reads the user's whole (growing)
    history every page load.
    """
    tid = (thread_id or "").strip()
    if not tid:
        return []
    try:
        p = _conv_path(user_id)
        if not p.exists():
            return []
        turns: list[dict] = []
        CHUNK = 1 << 20
        with p.open("rb") as f:
            size = f.seek(0, 2)
            head = b""  # leading partial line carried over from the next chunk out
            pos = size
            while pos > 0 and len(turns) < limit:
                read_from = max(0, pos - CHUNK)
                f.seek(read_from)
                data = f.read(pos - read_from) + head
                pos = read_from
                parts = data.split(b"\n")
                if pos == 0:
                    head = b""
                    lines = reversed(parts)
                else:
                    head = parts[0]
                    lines = reversed(parts[1:])
                for raw in lines:
                    if len(turns) >= limit:
                        break
                    line = raw.decode("utf8", "replace").strip()
                    if not line:
                        continue
                    try:
                        e = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(e, dict):
                        continue
                    if e.get("threadId") != tid:
                        continue
                    role = e.get("role")
                    text = e.get("text") or ""
                    reasoning = e.get("reasoning") or ""
                    if role not in ("user", "assistant"):
                        continue
                    if not text and not (role == "assistant" and (reasoning or e.get("deliveries"))):
                        continue
                    turns.append({"role": role, "text": text, "t": e.get("t") or 0,
                                  **({"messageId": e["messageId"]} if e.get("messageId") else {}),
                                  **({"acceptance": e["acceptance"]} if e.get("acceptance") else {}),
                                  **({"usedTools": e["usedTools"]} if e.get("usedTools") else {}),
                                  **({"deliveries": e["deliveries"]} if e.get("deliveries") else {}),
                                  "reasoning": reasoning,
                                  "reasoningStartedAt": e.get("reasoningStartedAt") or 0,
                                  "reasoningEndedAt": e.get("reasoningEndedAt") or 0,
                                  "reasoningSegments": e.get("reasoningSegments") or []})
        return list(reversed(turns))
    except Exception:
        return []


def recent_user_texts(user_id: str, days: int = 14, max_msgs: int = 25,
                      max_bytes: int = 512 * 1024) -> list[str]:
    """The user's own messages, newest first, recorded within the last ``days`` days.

    Used to personalize the new-chat starter prompts. Tails at most ``max_bytes``
    of the JSONL so a cold page load never reads the whole history.
    """
    try:
        p = _conv_path(user_id)
        if not p.exists():
            return []
        size = p.stat().st_size
        with p.open("rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
                f.readline()  # drop the partial first line
            data = f.read()
        cutoff = int(time.time() * 1000) - days * 86400 * 1000
        out: list[str] = []
        for line in reversed(data.decode("utf8", "replace").splitlines()):
            line = line.strip()
            if not line:
                continue
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(e, dict):
                continue
            if e.get("role") != "user" or (e.get("t") or 0) < cutoff:
                continue
            text = (e.get("text") if isinstance(e.get("text"), str) else "").strip()
            if text:
                out.append(text)
            if len(out) >= max_msgs:
                break
        return out
    except Exception:
        return []


def delete_thread(user_id: str, thread_id: str) -> int:
    """Remove every recorded turn of one thread. Returns the number of lines removed."""
    tid = (thread_id or "").strip()
    if not tid:
        return 0
    try:
        p = _conv_path(user_id)
        if not p.exists():
            return 0
        with _conv_lock(user_id):  # full-file read-rewrite: atomic vs. recorders
            raw = p.read_text(encoding="utf8").split("\n")
            kept, removed = [], 0
            for line in raw:
                if not line:
                    continue
                try:
                    e = json.loads(line)
                except json.JSONDecodeError:
                    kept.append(line)
                    continue
                if not isinstance(e, dict):
                    kept.append(line)
                    continue
                if e.get("threadId") == tid:
                    removed += 1
                else:
                    kept.append(line)
            if removed:
                # Atomic replace: `write_text` truncates then writes, so a
                # crash mid-rewrite would leave the user's WHOLE conversation
                # history truncated to a partial file.
                _atomic_write_text(p, "\n".join(kept) + ("\n" if kept else ""))
            _forget_deliveries(p, tid)
        return removed
    except Exception:
        return 0


def clear_threads(user_id: str) -> int:
    """Delete the whole conversation record. Returns the number of lines removed."""
    try:
        p = _conv_path(user_id)
        if not p.exists():
            return 0
        with _conv_lock(user_id):  # a turn recorded during the unlink window
            n = sum(1 for line in p.read_text(encoding="utf8").split("\n") if line)
            p.unlink()
            _forget_deliveries(p)
        return n
    except Exception:
        return 0


def search_conversation(user_id: str, query: str, limit: int = 20, threads=None) -> dict:
    try:
        p = _conv_path(user_id)
    except Exception:
        return {"query": query, "count": 0, "truncated": False, "hits": []}
    q = (query or "").strip().lower()
    if not q:
        return {"query": query, "count": 0, "truncated": False, "hits": []}
    limit = max(1, min(limit, 50))
    thread_set = set(threads) if threads else None
    try:
        size = p.stat().st_size
        take = min(size, CONV_MAX_RESULT_BYTES)
        with p.open("rb") as f:
            if size > take:
                f.seek(size - take)
            raw = f.read(take).decode("utf8", "replace")
    except OSError:
        return {"query": query, "count": 0, "truncated": False, "hits": []}
    scored = []
    # Try the literal query first. For a multi-keyword query retain candidates
    # matching multiple terms, without another scan or a model round trip.
    terms = list(dict.fromkeys(t for t in q.split() if len(t) >= 2))[:8]
    relaxed = []
    unquoted = []
    phrase = q[1:-1].strip() if q[0] + q[-1] in ('""', "''", "“”", "「」", "『』") else ""
    truncated = False
    for line in raw.split("\n"):
        if not line:
            continue
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        # Dirty records happen in the wild (a crashed turn wrote a line whose
        # "text" is null, or the payload is not an object at all). Search is a
        # best-effort read over a file the user also edits by hand — one bad
        # line must not take the whole search down.
        if not isinstance(e, dict):
            continue
        tid = e.get("threadId")
        if thread_set and tid not in thread_set:
            continue
        text = e.get("text") if isinstance(e.get("text"), str) else ""
        body = text.lower()
        occ = body.count(q)
        candidates = scored
        if not occ and not scored and phrase and phrase in body:
            occ = body.count(phrase)
            candidates = unquoted
        elif not occ:
            if scored or unquoted or len(terms) < 2:
                continue
            occ = sum(word in body for word in terms)
            if occ < 2:
                continue
            candidates = relaxed
        if len(candidates) >= 200:
            truncated = True
            continue
        candidates.append({"score": occ, "hit": {"threadId": tid, "time": e.get("t") or 0,
                                             "role": e.get("role"), "text": text}})
    mode = None if scored else "unquoted" if unquoted else "keywords" if relaxed else None
    scored = scored or unquoted or relaxed
    scored.sort(key=lambda s: (-s["score"], -s["hit"]["time"]))
    hits = [s["hit"] for s in scored[:limit]]
    return {"query": query, "count": len(hits), "truncated": truncated, "hits": hits,
            **({"matchMode": mode} if mode else {})}
