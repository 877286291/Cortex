"""Replayed history frames must carry run boundaries.

A boundary-less replay (no RUN_STARTED) made the frontend fold every turn's
reasoning into the first run's activity block, rendering one "思考了 N 秒"
timer that spanned the whole conversation (observed: 73205 s on a thread
whose turns were 20 h apart).
"""

import asyncio
import json
from unittest.mock import patch

from cortex import agui_bridge
from cortex.agui_bridge import (
    ThreadHistory,
    _assistant_turn_frames,
    _bucket_intact,
    _materialize_recorded,
    _record_frame,
    _user_turn_frames,
)


def _run_frames(run_id: str) -> list[dict]:
    return [
        {"type": "RUN_STARTED", "threadId": "t1", "runId": run_id},
        {"type": "TEXT_MESSAGE_START", "messageId": f"m-{run_id}", "role": "assistant", "runId": run_id},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": f"m-{run_id}", "delta": "回复", "runId": run_id},
        {"type": "RUN_FINISHED", "threadId": "t1", "runId": run_id},
    ]


def _user_frames(msg_id: str, text: str) -> list[dict]:
    return _user_turn_frames({"messages": [{"id": msg_id, "role": "user", "content": text}]})


def test_drop_last_run_replaces_tail_reply():
    """Regenerate: the replaced reply's frames go, its user turn stays."""
    hist = ThreadHistory()
    hist.append("t1", _user_frames("u1", "第一问"))
    hist.append("t1", _run_frames("r1"))
    hist.append("t1", _user_frames("u2", "第二问"))
    hist.append("t1", _run_frames("r2"))
    hist.drop_last_run("t1")
    events = hist.get("t1")
    types = [e["type"] for e in events]
    # the first turn is intact; the second reply is gone, its user turn kept
    assert types == [
        "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
        "RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "RUN_FINISHED",
        "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
    ]
    assert events[-3]["messageId"] == "u2"


def test_drop_last_run_noop_when_last_turn_unanswered():
    """A trailing user turn (no reply yet) must never be erased."""
    hist = ThreadHistory()
    hist.append("t1", _user_frames("u1", "第一问"))
    hist.append("t1", _run_frames("r1"))
    hist.append("t1", _user_frames("u2", "第二问"))
    before = hist.get("t1")
    hist.drop_last_run("t1")
    assert hist.get("t1") == before


def test_drop_last_run_noop_without_finished_run():
    hist = ThreadHistory()
    hist.append("t1", _user_frames("u1", "问"))
    before = hist.get("t1")
    hist.drop_last_run("t1")
    assert hist.get("t1") == before
    hist.drop_last_run("unknown-thread")  # no bucket at all


def test_turn_frames_are_bounded_by_run_events():
    turn = {
        "text": "答案",
        "reasoning": "想一想",
        "reasoningStartedAt": 1_000_000,
        "reasoningEndedAt": 1_000_500,
    }
    frames = _assistant_turn_frames("m1", turn, "t1")
    types = [f["type"] for f in frames]
    assert types[0] == "RUN_STARTED"
    assert types[-1] == "RUN_FINISHED"
    assert "REASONING_START" in types and "REASONING_END" in types
    # boundaries reference the same run, on this thread
    assert frames[0]["runId"] == frames[-1]["runId"]
    assert frames[0]["threadId"] == "t1"


def test_turn_frames_with_segments_emit_one_block_per_turn():
    """reasoningSegments -> one REASONING block per model turn (the client
    renders one thinking card per round instead of one crammed blob)."""
    turn = {
        "text": "答案",
        "reasoning": "想一想\n再想想",
        "reasoningStartedAt": 1_000_000,
        "reasoningEndedAt": 1_002_000,
        "reasoningSegments": [
            {"text": "想一想", "startedAt": 1_000_000, "endedAt": 1_001_000},
            {"text": "再想想", "startedAt": 1_001_000, "endedAt": 1_002_000},
        ],
    }
    frames = _assistant_turn_frames("m1", turn, "t1")
    starts = [f for f in frames if f["type"] == "REASONING_START"]
    ends = [f for f in frames if f["type"] == "REASONING_END"]
    contents = [f for f in frames if f["type"] == "REASONING_CONTENT"]
    assert [f["messageId"] for f in starts] == ["m1-r0", "m1-r1"]
    assert [f["messageId"] for f in ends] == ["m1-r0", "m1-r1"]
    assert [f["delta"] for f in contents] == ["想一想", "再想想"]
    # each block carries its own wall-clock bounds
    assert starts[0]["metadata"]["reasoningStartedAt"] == 1_000_000
    assert ends[0]["metadata"]["reasoningEndedAt"] == 1_001_000
    assert starts[1]["metadata"]["reasoningStartedAt"] == 1_001_000
    assert ends[1]["metadata"]["reasoningEndedAt"] == 1_002_000
    # the run's real end still rides on RUN_FINISHED
    assert frames[-1]["metadata"]["reasoningEndedAt"] == 1_002_000


def test_turn_frames_without_segments_fall_back_to_single_block():
    """Legacy JSONL records (pre-segments) replay as one crammed block."""
    turn = {
        "text": "答案",
        "reasoning": "想一想",
        "reasoningStartedAt": 1_000_000,
        "reasoningEndedAt": 1_000_500,
    }
    frames = _assistant_turn_frames("m1", turn, "t1")
    starts = [f for f in frames if f["type"] == "REASONING_START"]
    assert [f["messageId"] for f in starts] == ["m1-r"]


def test_run_finished_carries_real_reasoning_end():
    turn = {"text": "答案", "reasoningEndedAt": 1_000_500}
    frames = _assistant_turn_frames("m1", turn)
    fin = frames[-1]
    assert fin["type"] == "RUN_FINISHED"
    assert fin["metadata"]["reasoningEndedAt"] == 1_000_500


def test_narration_only_turn_still_bounded():
    frames = _assistant_turn_frames("m1", {"text": "纯叙述"})
    assert [f["type"] for f in frames][0] == "RUN_STARTED"
    assert frames[-1]["type"] == "RUN_FINISHED"
    # no reasoning stored -> no timer metadata to carry
    assert "metadata" not in frames[-1]


# ── Replay-buffer coalescing (root cause of head truncation) ────────────────
def test_record_frame_coalesces_same_message_content():
    rec: list[dict] = []
    _record_frame(rec, {"type": "REASONING_CONTENT", "messageId": "r", "delta": "思"})
    _record_frame(rec, {"type": "REASONING_CONTENT", "messageId": "r", "delta": "考"})
    _record_frame(rec, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "答"})
    _record_frame(rec, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "案"})
    # a different messageId starts a fresh frame instead of merging
    _record_frame(rec, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m2", "delta": "x"})
    _materialize_recorded(rec)  # joins the per-token _dparts into delta
    assert [f["type"] for f in rec] == [
        "REASONING_CONTENT", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT",
    ]
    assert rec[0]["delta"] == "思考"
    assert rec[1]["delta"] == "答案"
    assert rec[2]["messageId"] == "m2" and rec[2]["delta"] == "x"


def test_record_frame_coalescing_resets_on_other_frames():
    rec: list[dict] = []
    _record_frame(rec, {"type": "REASONING_CONTENT", "messageId": "r", "delta": "a"})
    _record_frame(rec, {"type": "TOOL_CALL_START", "toolCallId": "t", "toolCallName": "exec"})
    _record_frame(rec, {"type": "REASONING_CONTENT", "messageId": "r", "delta": "b"})
    _materialize_recorded(rec)  # joins the per-token _dparts into delta
    assert [f["type"] for f in rec] == [
        "REASONING_CONTENT", "TOOL_CALL_START", "REASONING_CONTENT",
    ]
    # the intervening tool frame breaks the run of coalescible deltas
    assert rec[0]["delta"] == "a" and rec[2]["delta"] == "b"


def test_long_run_stays_within_frame_cap_after_coalescing():
    """A run whose raw stream is thousands of token frames must record to a
    handful of frames, so one run can't overflow max_frames and truncate the
    thread's head (the reported 'question + thinking vanish on refresh')."""
    hist = ThreadHistory(max_frames=4000)
    recorded = list(_user_frames("u1", "用户的问题"))
    for i in range(5000):  # token-by-token reasoning, as streamed live
        _record_frame(recorded, {"type": "REASONING_CONTENT", "messageId": "r", "delta": "x"})
    _record_frame(recorded, {"type": "REASONING_END", "messageId": "r"})
    _record_frame(recorded, {"type": "TEXT_MESSAGE_START", "messageId": "m", "role": "assistant"})
    for i in range(5000):  # token-by-token answer
        _record_frame(recorded, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "y"})
    _record_frame(recorded, {"type": "RUN_FINISHED", "threadId": "t1", "runId": "r1"})
    hist.append("t1", recorded)
    events = hist.get("t1")
    # one run collapsed to a few frames — head (user turn) still present
    assert len(events) < 20
    assert _bucket_intact(events) is True
    assert events[0] == {"type": "TEXT_MESSAGE_START", "messageId": "u1", "role": "user"}
    assert "用户的问题" in json.dumps(events, ensure_ascii=False)


# ── Truncated-head detection -> durable fallback ────────────────────────────
def test_bucket_intact_detects_truncated_head():
    # a well-formed head: the first user turn, or a RUN_STARTED
    assert _bucket_intact(_user_frames("u1", "问")) is True
    assert _bucket_intact(_run_frames("r1")) is True
    # a head that starts mid-stream (post-truncation) is corrupt
    assert _bucket_intact([{"type": "REASONING_CONTENT", "messageId": "r", "delta": "x"}]) is False
    assert _bucket_intact([{"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "x"}]) is False
    # an assistant TEXT_MESSAGE_START is not a valid turn head either
    assert _bucket_intact([{"type": "TEXT_MESSAGE_START", "messageId": "m", "role": "assistant"}]) is False
    assert _bucket_intact([]) is False


def _collect_connect(thread_id: str) -> list[dict]:
    out = []

    async def run() -> list[dict]:
        async for chunk in agui_bridge._connect_stream(thread_id, ""):
            raw = chunk[len("data: "):].strip()
            if raw:
                out.append(json.loads(raw))
        return out

    return asyncio.run(run())


def test_connect_stream_falls_back_to_durable_when_head_truncated():
    """A truncated in-memory bucket (no turn head) must not be replayed verbatim;
    the durable store (user question + thinking + answer) is used instead, so the
    conversation still renders completely after a page refresh."""
    truncated = [
        {"type": "REASONING_CONTENT", "messageId": "r", "delta": "mid-stream"},
        {"type": "TEXT_MESSAGE_START", "messageId": "m", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "答案"},
        {"type": "RUN_FINISHED", "threadId": "t1", "runId": "r1"},
    ]
    turns = [
        {"role": "user", "text": "用户的问题", "t": 1, "reasoning": "",
         "reasoningStartedAt": 0, "reasoningEndedAt": 0},
        {"role": "assistant", "text": "完整答案", "t": 2, "reasoning": "思考内容",
         "reasoningStartedAt": 100, "reasoningEndedAt": 200},
    ]
    with patch.object(agui_bridge.HISTORY, "get", return_value=truncated), \
         patch.object(agui_bridge.identity, "user_id", return_value="admin"), \
         patch.object(agui_bridge.stores, "thread_turns", return_value=turns):
        out = _collect_connect("t1")
    text = json.dumps(out, ensure_ascii=False)
    assert "用户的问题" in text          # durable user question restored
    assert "思考内容" in text            # durable thinking restored
    assert "mid-stream" not in text      # broken in-memory head NOT replayed


def test_connect_stream_replays_intact_bucket_verbatim():
    """An intact in-memory bucket is the primary source — replayed verbatim (it
    carries tool calls the durable store lacks), no durable fallback."""
    events = _user_frames("u1", "问") + _run_frames("r1")
    with patch.object(agui_bridge.HISTORY, "get", return_value=events), \
         patch.object(agui_bridge.identity, "user_id", return_value="admin"), \
         patch.object(agui_bridge.stores, "thread_turns", return_value=[]) as turns:
        out = _collect_connect("t1")
    assert [e["type"] for e in out] == [e["type"] for e in events]
    turns.assert_not_called()
