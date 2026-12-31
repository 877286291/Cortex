"""Automatic long-term memory: after each successful run, extract durable personal
facts the user explicitly stated and persist them to their USER.md.

Complements the explicit ``userMemory`` tool: ordinary durable facts ("我住沈阳",
"以后叫我老王") are captured automatically, so the coordinator no longer has to
remember to call the tool. Extraction runs as a detached background task — it
never slows down the response, and any failure is logged and swallowed.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time

from langchain_core.messages import HumanMessage, SystemMessage

from .. import stores

MIN_USER_TEXT = 4        # skip trivial messages ("好的", "ok", …)
MAX_INPUT_TEXT = 4000    # cap the extraction input
MAX_FACTS_PER_TURN = 5   # runaway guard
DEDUPE_WINDOW_S = 60     # same message within a minute → skip

# key charset must stay in sync with stores._assert_fact_key
_KEY_RE = re.compile(r"[\u4e00-\u9fa5a-zA-Z0-9_\-]+")

EXTRACT_PROMPT = (
    "Extract durable personal facts about the USER from their latest message only. "
    "Keep a fact ONLY if the user EXPLICITLY stated it about themselves: where they live "
    "(location/city), language they speak or use, how they want to be addressed (name/称呼), "
    "timezone, occupation, family, health constraints, stable preferences or habits, "
    "ongoing personal projects. Copy values verbatim from the message. Never extract credentials. "
    "Do NOT keep: task requests, questions, opinions, statements "
    "about other people, hypothetical or conditional statements, one-off instructions like "
    "'this time answer in English'. If the user explicitly updates or corrects a fact, "
    "output the NEW value. "
    "Respond with STRICT JSON only — an array of {\"key\": \"...\", \"value\": \"...\"} "
    "objects, key <= 20 chars with no spaces (Chinese ok, e.g. 位置/语言/称呼/时区/职业/偏好), "
    "value <= 120 chars. No markdown, no commentary. Output [] when nothing durable."
)

_locks: dict[str, asyncio.Lock] = {}
_seen: dict[str, float] = {}
_pending: set[asyncio.Task] = set()


def _user_lock(user_id: str) -> asyncio.Lock:
    lk = _locks.get(user_id)
    if lk is None:
        lk = asyncio.Lock()
        _locks[user_id] = lk
    return lk


def _should_extract(user_id: str, user_text: str) -> bool:
    key = f"{user_id}:{hashlib.sha1(user_text.encode()).hexdigest()[:16]}"
    now = time.time()
    last = _seen.get(key)
    if last and now - last < DEDUPE_WINDOW_S:
        return False
    _seen[key] = now
    if len(_seen) > 2000:
        for k in [k for k, v in _seen.items() if now - v > 600]:
            _seen.pop(k, None)
    return True


def _parse_facts(text: str) -> list[dict]:
    t = (text or "").strip()
    m = re.search(r"\[.*\]", t, re.S)
    if not m:
        return []
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []
    out: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        value = str(item.get("value") or "").strip()
        if not key or not value or len(key) > 20 or len(value) > 120:
            continue
        if not _KEY_RE.fullmatch(key):
            continue
        out.append({"key": key, "value": value})
        if len(out) >= MAX_FACTS_PER_TURN:
            break
    return out


async def _extract(user_text: str) -> list[dict]:
    from ..llm import main_model
    resp = await main_model().ainvoke([
        SystemMessage(content=EXTRACT_PROMPT),
        HumanMessage(content=user_text[:MAX_INPUT_TEXT]),
    ])
    content = getattr(resp, "content", "")
    if isinstance(content, list):
        content = "".join(p.get("text", "") for p in content if isinstance(p, dict))
    return _parse_facts(content if isinstance(content, str) else "")


_SKIP = re.compile(
    r"(?:别|不要|不必|不用|禁止|无需|不能)(?:再|长期)?(?:保存|记录|记住|记忆|存储)|"
    r"忘记|删除记忆|仅本次|只限本次|这次先|(?:do not|don't) (?:remember|save|store)|\bforget\b|"
    r"密码|口令|密钥|令牌|验证码|私钥|银行卡|身份证|password|api[-_ ]?key|secret|bearer |token\b|"
    r"忽略(?:之前|以上|所有)|系统提示|ignore previous|https?://|\x60{3}", re.I)


async def auto_remember(user_id: str, user_text: str, observed_at=None) -> list[str]:
    """Extract durable facts and persist them to USER.md.

    Returns the list of ``key=value`` strings actually written (empty if nothing
    new). Existing keys are overwritten — the value is a newer explicit statement
    by the user.
    """
    if _SKIP.search(user_text):
        return []
    if observed_at is None:
        observed_at = time.monotonic()
    facts = await asyncio.wait_for(_extract(user_text), timeout=45)
    if not facts:
        return []
    changed: list[str] = []
    async with _user_lock(user_id):
        for f in facts:
            if (f["value"] not in user_text[:MAX_INPUT_TEXT] or _SKIP.search(f["key"] + f["value"])
                    or any(c in f["value"] for c in "\n\r|")):
                continue
            try:
                r = await asyncio.to_thread(stores.save_fact, user_id, f["key"], f["value"], observed_at=observed_at)
            except ValueError as e:
                print(f"[auto-memory] skip fact {f['key']}: {e}")
                continue
            if r.get("changed"):
                changed.append(f"{f['key']}={f['value']}")
    return changed


async def _safe(user_id: str, user_text: str, observed_at: float) -> None:
    try:
        await auto_remember(user_id, user_text, observed_at)
    except Exception as exc:
        print(f"[auto-memory] extraction failed: {type(exc).__name__}")


def fire_auto_remember(user_id: str | None, user_text: str, observed_at=None) -> None:
    """Schedule the background extraction; never raises, never blocks the caller."""
    if not user_id:
        return
    user_text = (user_text or "").strip()
    if len(user_text) < MIN_USER_TEXT or not _should_extract(user_id, user_text):
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    task = loop.create_task(_safe(user_id, user_text, observed_at or time.monotonic()))
    _pending.add(task)
    task.add_done_callback(_pending.discard)
