"""Replayed history frames must carry run boundaries.

A boundary-less replay (no RUN_STARTED) made the frontend fold every turn's
reasoning into the first run's activity block, rendering one "思考了 N 秒"
timer that spanned the whole conversation (observed: 73205 s on a thread
whose turns were 20 h apart).
"""

from cortex.agui_bridge import _assistant_turn_frames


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
