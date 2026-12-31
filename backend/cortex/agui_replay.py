"""AG-UI replay domain: frame builders + the shared per-thread history.

Everything ``agent/connect`` (replay) and ``agent/run`` (recording) need to
turn conversation turns into verbatim AG-UI frame sequences — kept out of
the HTTP bridge so the endpoint module stays a pure dispatcher.
"""
from __future__ import annotations

import asyncio

from . import identity, stores
from .thread_history import ThreadHistory

#: The process-wide replay buffer (in-memory; durable turns are the fallback).
HISTORY = ThreadHistory()


def history_key(thread_id: str) -> str:
    return f"{identity.user_id()}\0{thread_id}"


def _text_message_frames(message_id: str, role: str, text: str) -> list[dict]:
    return [
        {"type": "TEXT_MESSAGE_START", "messageId": message_id, "role": role},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": message_id, "delta": text},
        {"type": "TEXT_MESSAGE_END", "messageId": message_id},
    ]


def _assistant_turn_frames(message_id: str, turn: dict, thread_id: str = "") -> list[dict]:
    """Frames for one durable assistant turn: a bounded replay of its run.

    Reconstructed from the JSONL record once the in-memory frame buffer is
    gone (backend restart). Each turn is wrapped in RUN_STARTED/RUN_FINISHED
    boundaries: the frontend reducer opens a fresh "activity" block per run,
    so a boundary-less replay folds every turn's reasoning into the FIRST
    block and its "思考了 N 秒" timer spans the whole history (observed as
    "思考了 7 万秒" on a thread whose turns were hours apart). The REASONING_*
    frames carry the run's original wall-clock bounds so the client restores
    the real duration instead of timing the instant of replay. Mirrors the
    live ordering (reasoning -> text, distinct message ids) so the render
    matches a live run.
    """
    run_id = f"{message_id}-run"
    # Whole-run wall-clock bounds reconstructed from the persisted thinking
    # bounds (the record stores no separate run timestamps): first segment
    # start -> last segment end. Powers the client's "耗时" indicator on the
    # durable fallback path, so a replayed turn still shows a real duration
    # instead of 0s. Non-dict entries are skipped: a hand-edited / half-written
    # conversation record must not take the whole thread's replay down.
    _segs = [s for s in (turn.get("reasoningSegments") or []) if isinstance(s, dict)]
    _starts = [s["startedAt"] for s in _segs if s.get("startedAt")]
    _ends = [s["endedAt"] for s in _segs if s.get("endedAt")]
    run_started = int(_starts[0]) if _starts else int(turn.get("reasoningStartedAt") or 0)
    run_ended = int(_ends[-1]) if _ends else int(turn.get("reasoningEndedAt") or 0)
    frames: list[dict] = [{
        "type": "RUN_STARTED", "threadId": thread_id, "runId": run_id,
        **({"metadata": {"runStartedAt": run_started}} if run_started else {}),
    }]
    # One REASONING block per model turn (reasoningSegments, persisted by
    # the coordinator) so the client renders one thinking card per round.
    # Legacy records without segments fall back to the single blob.
    segments = [
        {"text": (seg.get("text") or "").strip(),
         "startedAt": seg.get("startedAt") or 0,
         "endedAt": seg.get("endedAt") or 0}
        for seg in _segs
        if (seg.get("text") or "").strip()
    ]
    if segments:
        for i, seg in enumerate(segments):
            md: dict = {}
            if seg["startedAt"]:
                md["reasoningStartedAt"] = int(seg["startedAt"])
            if seg["endedAt"]:
                md["reasoningEndedAt"] = int(seg["endedAt"])
            rmid = f"{message_id}-r{i}"
            start_ev = {"type": "REASONING_START", "messageId": rmid}
            end_ev = {"type": "REASONING_END", "messageId": rmid}
            if md:
                start_ev["metadata"] = dict(md)
                end_ev["metadata"] = dict(md)
            frames.extend([
                start_ev,
                {"type": "REASONING_CONTENT", "messageId": rmid, "delta": seg["text"]},
                end_ev,
            ])
    else:
        reasoning = (turn.get("reasoning") or "").strip()
        if reasoning:
            md: dict = {}
            started = turn.get("reasoningStartedAt") or 0
            ended = turn.get("reasoningEndedAt") or 0
            if started:
                md["reasoningStartedAt"] = int(started)
            if ended:
                md["reasoningEndedAt"] = int(ended)
            rmid = f"{message_id}-r"
            start_ev = {"type": "REASONING_START", "messageId": rmid}
            end_ev = {"type": "REASONING_END", "messageId": rmid}
            if md:
                start_ev["metadata"] = dict(md)
                end_ev["metadata"] = dict(md)
            frames.extend([
                start_ev,
                {"type": "REASONING_CONTENT", "messageId": rmid, "delta": reasoning},
                end_ev,
            ])
    for i, item in enumerate(turn.get("deliveries") or []):
        if not isinstance(item, dict) or item.get("name") not in {"write", "edit", "present_files"}:
            continue
        call = f"{message_id}-delivery-{i}"
        frames.extend([
            {"type": "TOOL_CALL_START", "toolCallId": call, "toolCallName": item["name"]},
            {"type": "TOOL_CALL_END", "toolCallId": call},
            {"type": "TOOL_CALL_RESULT", "toolCallId": call, "messageId": call,
             "content": item.get("content", ""), "role": "tool"},
        ])
    if (turn.get("text") or "").strip():
        frames.extend(_text_message_frames(message_id, "assistant", turn["text"]))
    fin: dict = {"type": "RUN_FINISHED", "threadId": thread_id, "runId": run_id}
    ended = run_ended or int(turn.get("reasoningEndedAt") or 0)
    fin_md: dict = {}
    if ended:
        # Closes the block's timer with the real wall-clock end (narration-
        # only turns without REASONING_END still get a correct duration).
        fin_md["reasoningEndedAt"] = ended
        if run_started:
            fin_md["runStartedAt"] = run_started
            fin_md["runEndedAt"] = ended
            fin_md["runDurationMs"] = max(0, ended - run_started)
    if isinstance(turn.get("acceptance"), dict):
        fin_md["acceptance"] = turn["acceptance"]
    if fin_md:
        fin["metadata"] = fin_md
    frames.append(fin)
    return frames


def user_turn(run_input: dict) -> tuple[str | None, str, int]:
    """Identify the last question, retaining its position for clients without IDs."""
    users = [msg for msg in run_input.get("messages") or [] if msg.get("role") in ("user", "human")]
    for i in range(len(users) - 1, -1, -1):
        msg = users[i]
        text = msg.get("content") or ""
        if isinstance(text, list):
            parts = (part.get("text") if isinstance(part, dict) else part for part in text)
            text = "".join(part for part in parts if isinstance(part, str))
        if isinstance(text, str) and text.strip():
            mid = msg.get("id")
            return mid if isinstance(mid, str) and mid else None, text.strip(), i + 1
    return None, "", 0


def _question_frames(mid: str | None, text: str, fallback: str) -> list[dict]:
    if not text:
        return []
    frames = _text_message_frames(mid or fallback, "user", text)
    if not mid:
        # A synthetic display ID cannot identify a legacy question in JSONL.
        frames[0]["metadata"] = {"generatedMessageId": True}
    return frames


def _user_turn_frames(run_input: dict) -> list[dict]:
    mid, text, number = user_turn(run_input)
    return _question_frames(mid, text, "user-" + (run_input.get("runId") or str(number)))


def _run_history(events: list[dict], run_input: dict) -> tuple[list[dict], list[dict]]:
    """Split at both boundaries of a historical turn, before running any tools."""
    before = run_input.get("regenerateBefore")
    if before is None:
        return _run_prefix(events, run_input), []
    mid, text, _ = user_turn(run_input)
    if run_input.get("regenerate") is not True or not mid or not text:
        raise ValueError("缺少重新生成的目标消息")
    start = None
    for i, ev in enumerate(events):
        if ev.get("type") != "TEXT_MESSAGE_START" or ev.get("role") != "user":
            continue
        if start is not None:
            if ev.get("messageId") == before and events[start + 1].get("delta") == text:
                return events[:start + 3], events[i:]
            break
        if ev.get("messageId") == mid:
            start = i
    raise ValueError("对话已变化，请刷新后重试")


def _run_prefix(events: list[dict], run_input: dict) -> list[dict]:
    """Build the same question history for a live attachment and a completed run."""
    mid, text, number = user_turn(run_input)
    if not text:
        return events
    regenerate = run_input.get("regenerate")
    for i in range(len(events) - 1, -1, -1):
        start = events[i]
        if start.get("type") != "TEXT_MESSAGE_START" or start.get("role") != "user":
            continue
        previous_id = None if (start.get("metadata") or {}).get("generatedMessageId") else start.get("messageId")
        if not regenerate:
            if mid and previous_id == mid:
                raise ValueError("该消息已提交")
            continue
        # User turns have three frames (start, content, end). A cancelled first
        # attempt may have left no frames at all for the question being retried.
        earlier = (ev for ev in events[:i] if ev.get("type") == "TEXT_MESSAGE_START" and ev.get("role") == "user")
        if i + 2 < len(events) and stores.same_question(
                events[i + 1].get("delta"), previous_id, text, mid, number, earlier):
            if mid and not previous_id:
                return events[:i] + _text_message_frames(mid, "user", text)
            return events[:i + 3]
        break
    return events + _user_turn_frames(run_input)


async def _stored_frames(thread_id: str) -> list[dict]:
    uid = identity.workspace_id()
    if not uid or not thread_id:
        return []
    frames = []
    for i, turn in enumerate(await asyncio.to_thread(stores.thread_turns, uid, thread_id), 1):
        if turn["role"] == "user":
            frames.extend(_question_frames(turn.get("messageId"), turn["text"], f"hist-{i}"))
        else:
            frames.extend(_assistant_turn_frames(f"hist-{i}", turn, thread_id))
    return frames


async def _seed_history_from_store(thread_id: str) -> None:
    """Backfill an empty in-memory bucket from the durable turns.

    After a process restart the frame buffer is gone; without this, the first
    new run would create a bucket holding only that run's frames and the
    pre-restart turns would silently drop out of ``agent/connect`` replay.
    """
    if HISTORY.get(history_key(thread_id)):
        return
    frames = await _stored_frames(thread_id)
    if frames:
        HISTORY.append(history_key(thread_id), frames)


# Consecutive content deltas of one message are streamed token-by-token (a big
# reasoning block + a long answer can be thousands of tiny frames). Coalescing
# them into a single frame per message keeps a whole run to a handful of frames,
# so one long run can't push the thread past max_frames and have ThreadHistory
# truncate the bucket from the head — which would drop the user turn,
# RUN_STARTED and REASONING_START and render the replay with no user question
# and no thinking block.
_CONTENT_TYPES = {"REASONING_CONTENT", "TEXT_MESSAGE_CONTENT"}


def _record_frame(recorded: list[dict], ev: dict) -> None:
    """Append one event to the replay buffer, coalescing same-message content deltas.

    Coalesced deltas accumulate in a private ``_dparts`` LIST (O(1) per token
    — a long reasoning block is thousands of tiny deltas, and string
    concatenation per token would be O(n²)); ``_materialize_recorded`` joins
    them back into ``delta`` before any frame leaves this module.
    """
    t = ev.get("type")
    if t in _CONTENT_TYPES and recorded:
        last = recorded[-1]
        if last.get("type") == t and last.get("messageId") == ev.get("messageId"):
            parts = last.get("_dparts")
            if parts is None:
                parts = last["_dparts"] = [str(last.get("delta", ""))]
            parts.append(str(ev.get("delta", "")))
            return
    recorded.append(ev)


def _materialize_recorded(frames: list[dict]) -> None:
    """Join any accumulated ``_dparts`` back into ``delta`` (in place)."""
    for f in frames:
        parts = f.pop("_dparts", None)
        if parts is not None:
            f["delta"] = "".join(parts)


def _bucket_intact(events: list[dict]) -> bool:
    """True when the replay buffer still holds its original (untruncated) head.

    ThreadHistory truncates a thread from the HEAD once it exceeds max_frames,
    so a bucket whose first frame is not a turn-start boundary has lost its
    opening user turn / RUN_STARTED / REASONING_START. Replaying that verbatim
    renders a broken thread (no user bubble, dropped reasoning) — strictly
    worse than the durable fallback. A well-formed head is the first user
    TEXT_MESSAGE_START, or a RUN_STARTED (regenerate / userless turn / a bucket
    seeded from the durable store).
    """
    if not events:
        return False
    first = events[0]
    if first.get("type") == "RUN_STARTED":
        return True
    return first.get("type") == "TEXT_MESSAGE_START" and first.get("role") == "user"
