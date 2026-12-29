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
from dataclasses import dataclass, field

from . import config, identity


def requires_review(name: str) -> bool:
    """Keep the approval card and the executing tool on the same policy."""
    if name == "exec" and (identity.scheduled() or identity.agent_settings().get("access") == "review"):
        return True
    return name in config.APPROVAL_TOOLS and not identity.auto_approve()


# A pending decision's outcome: a bool for approvals (approved or not) or a
# dict for questions (the user's answer, e.g. {"selected": [...], "custom": ...}).
Decision = bool | dict


@dataclass
class _Pending:
    tool_name: str
    args: dict
    event: asyncio.Event = field(default_factory=asyncio.Event)
    decision: Decision | None = None
    claimed: bool = False


# The UI and LangChain both address a call by its ID. Two identical commands
# in a parallel batch must never consume each other's approvals.
_pending: dict[tuple[str, str], dict[str, _Pending]] = {}


def register(user_id: str, thread_id: str, tool_call_id: str, tool_name: str, args: dict) -> None:
    if user_id and thread_id and tool_call_id:
        _pending.setdefault((user_id, thread_id), {})[tool_call_id] = _Pending(tool_name, args)


def resolve(user_id: str, thread_id: str, tool_call_id: str, decision: Decision) -> bool:
    """Apply the first matching decision, including clicks arriving before the tool waits."""
    pending = _pending.get((user_id, thread_id), {}).get(tool_call_id)
    if pending is None or pending.decision is not None:
        return False
    if (pending.tool_name in config.QUESTION_TOOLS) != isinstance(decision, dict):
        return False
    pending.decision = decision
    pending.event.set()
    return True


def reject_all(user_id: str, thread_id: str) -> int:
    """Release all waiters on stop, disconnect or completion."""
    rejected = 0
    for pending in _pending.pop((user_id, thread_id), {}).values():
        if pending.decision is None:
            pending.decision = False
            pending.event.set()
            rejected += 1
    return rejected


async def _wait(user_id: str, thread_id: str, tool_call_id: str, tool_name: str,
                timeout: float, *, command: str | None = None) -> Decision | None:
    calls = _pending.get((user_id, thread_id), {})
    pending = calls.get(tool_call_id)
    if pending is None or pending.claimed or pending.tool_name != tool_name:
        return None
    if command is not None and pending.args.get("command") != command:
        return None
    pending.claimed = True
    try:
        await asyncio.wait_for(pending.event.wait(), timeout=timeout)
    except asyncio.TimeoutError:
        return None
    finally:
        # Consume each approval once. A late click cannot revive an expired call.
        if calls.get(tool_call_id) is pending:
            del calls[tool_call_id]
    return pending.decision


async def wait_decision(user_id: str, thread_id: str, tool_call_id: str, command: str,
                        timeout: float | None = None) -> bool:
    """Only an explicit approval for this call and command may run it."""
    decision = await _wait(user_id, thread_id, tool_call_id, "exec",
                           timeout or config.APPROVAL_TIMEOUT_S, command=command)
    return decision is True


async def wait_answer(user_id: str, thread_id: str, tool_call_id: str,
                      timeout: float | None = None) -> dict | None:
    """Return the answer for this question, or None if it was skipped or cancelled."""
    decision = await _wait(user_id, thread_id, tool_call_id, "askUserQuestion",
                           timeout or config.QUESTION_TIMEOUT_S)
    if isinstance(decision, dict) and (decision.get("selected") or decision.get("custom")):
        return decision
    return None
