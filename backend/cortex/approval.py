"""Human-in-the-loop decisions (approvals and user questions).

Two kinds of pending decision, both scoped per (user, thread):

* **Approvals** — tools listed in ``config.APPROVAL_TOOLS`` (default: ``exec``)
  must be approved by the user before they execute. The coordinator emits a
  ``TOOL_APPROVAL_REQUEST`` SSE frame, the frontend renders an Approve/Reject
  card, the user's choice is POSTed to ``POST /agent/tool-approval``, and the
  tool blocked in :func:`wait_decision` resumes (runs or reports rejection).

* **Questions** — tools listed in ``config.QUESTION_TOOLS`` (default:
  ``askUserQuestion``) pause the run and put a multiple-choice question to the
  user. The coordinator emits a ``TOOL_QUESTION_REQUEST`` frame, the frontend
  renders an option card, the answer is POSTed to ``POST /agent/tool-question``,
  and the tool blocked in :func:`wait_answer` resumes with the user's choice.

Cancelling or finishing a run clears all still-pending decisions so a blocked
tool never waits forever.
"""
from __future__ import annotations

import asyncio
import hashlib
import json

from . import config

# A pending decision's outcome: a bool for approvals (approved or not) or a
# dict for questions (the user's answer, e.g. {"selected": [...], "custom": ...}).
Decision = bool | dict


class _Pending:
    __slots__ = ("tool_call_id", "tool_name", "args", "event", "decision")

    def __init__(self, tool_call_id: str, tool_name: str, args):
        self.tool_call_id = tool_call_id
        self.tool_name = tool_name
        self.args = args
        self.event = asyncio.Event()
        self.decision: Decision | None = None


def _fingerprint(tool_name: str, args) -> str:
    """Stable key that the coordinator (model's raw args) and the tool
    function (args with defaults filled in) must both compute.

    ``exec`` is identified by its command alone and ``askUserQuestion`` by its
    question+options alone: the tool cannot see which optional args the model
    omitted (e.g. ``allow_multiple`` defaulting to False), so hashing full args
    would mismatch on default values.
    """
    if tool_name == "exec":
        payload = str((args or {}).get("command", ""))
    elif tool_name == "askUserQuestion":
        a = args or {}
        payload = json.dumps({"question": str(a.get("question", "")),
                              "options": list(a.get("options") or [])},
                             sort_keys=True, ensure_ascii=False, default=str)
    else:
        payload = json.dumps(args, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha1(payload.encode()).hexdigest()[:16]


# (user_id, thread_id) -> {fingerprint: _Pending}
_pending: dict[tuple[str, str], dict[str, _Pending]] = {}
# (user_id, thread_id) -> {tool_call_id: fingerprint}
_by_call: dict[tuple[str, str], dict[str, str]] = {}


def register(user_id: str, thread_id: str, tool_call_id: str, tool_name: str, args) -> None:
    if not (user_id and thread_id):
        print(f"[approval] register SKIPPED: uid={user_id!r} thread={thread_id!r}")
        return
    key = (user_id, thread_id)
    fp = _fingerprint(tool_name, args)
    _pending.setdefault(key, {})[fp] = _Pending(tool_call_id, tool_name, args)
    _by_call.setdefault(key, {})[tool_call_id] = fp
    print(f"[approval] register thread={thread_id} call={tool_call_id} {tool_name} fp={fp}")


def resolve(user_id: str, thread_id: str, tool_call_id: str, decision: Decision) -> bool:
    """Apply the user's decision (approval bool or question-answer dict).
    Returns True if a pending entry matched."""
    if not (user_id and thread_id and tool_call_id):
        return False
    key = (user_id, thread_id)
    fp = _by_call.get(key, {}).get(tool_call_id)
    p = _pending.get(key, {}).get(fp) if fp else None
    if p is None or p.decision is not None:
        print(f"[approval] resolve MISSED thread={thread_id} call={tool_call_id} "
              f"decision={decision!r} known_calls={list(_by_call.get(key, {}))}")
        return False
    p.decision = bool(decision) if isinstance(decision, bool) else dict(decision)
    p.event.set()
    print(f"[approval] resolve thread={thread_id} call={tool_call_id} decision={p.decision!r}")
    return True


def reject_all(user_id: str, thread_id: str) -> int:
    """Reject every still-pending approval of a thread (run ended/cancelled)
    and drop the entries. Returns how many were rejected."""
    if not (user_id and thread_id):
        return 0
    key = (user_id, thread_id)
    n = 0
    for p in _pending.get(key, {}).values():
        if p.decision is None:
            p.decision = False
            p.event.set()
            n += 1
    if n:
        print(f"[approval] reject_all thread={thread_id} rejected={n}")
    _pending.pop(key, None)
    _by_call.pop(key, None)
    return n


async def wait_decision(user_id: str, thread_id: str, tool_name: str, args,
                        timeout: float | None = None) -> bool:
    """Block until the user decides (or the run ends / the wait times out).

    Returns False for every non-approved outcome: no pending entry (run
    already ended while the tool was starting), user rejected, or timeout.
    """
    if not (user_id and thread_id):
        return False
    key = (user_id, thread_id)
    fp = _fingerprint(tool_name, args)
    p = _pending.get(key, {}).get(fp)
    if p is None:
        known = _pending.get(key, {})
        print(f"[approval] wait NO-ENTRY thread={thread_id} {tool_name} fp={fp} "
              f"known_fp={list(known)} calls={list(_by_call.get(key, {}))}")
        return False
    try:
        await asyncio.wait_for(p.event.wait(), timeout=timeout or config.APPROVAL_TIMEOUT_S)
    except asyncio.TimeoutError:
        p.decision = False  # mark so a late click cannot resurrect it
        print(f"[approval] wait TIMEOUT thread={thread_id} {tool_name}")
        return False
    print(f"[approval] wait DECIDED thread={thread_id} {tool_name} -> {p.decision}")
    return p.decision is True


async def wait_answer(user_id: str, thread_id: str, tool_name: str, args,
                      timeout: float | None = None) -> dict | None:
    """Block until the user answers a question (or the run ends / the wait
    times out). Returns the answer dict ({"selected": [...], "custom": ...}),
    or None for every non-answer outcome: no pending entry, user skipped, or
    timeout."""
    if not (user_id and thread_id):
        return None
    key = (user_id, thread_id)
    fp = _fingerprint(tool_name, args)
    p = _pending.get(key, {}).get(fp)
    if p is None:
        known = _pending.get(key, {})
        print(f"[question] wait NO-ENTRY thread={thread_id} {tool_name} fp={fp} "
              f"known_fp={list(known)} calls={list(_by_call.get(key, {}))}")
        return None
    try:
        await asyncio.wait_for(p.event.wait(), timeout=timeout or config.QUESTION_TIMEOUT_S)
    except asyncio.TimeoutError:
        p.decision = False  # mark so a late click cannot resurrect it
        print(f"[question] wait TIMEOUT thread={thread_id} {tool_name}")
        return None
    print(f"[question] wait ANSWERED thread={thread_id} {tool_name} -> {p.decision!r}")
    return dict(p.decision) if isinstance(p.decision, dict) else None
