import asyncio
import json

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk

from cortex import agui_bridge as bridge, config, identity, stores
from cortex.agents import coordinator


@pytest.fixture
def exercise(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(identity, "user_id", lambda: "tester")
    monkeypatch.setattr(identity, "project", lambda: None)
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: None)
    bridge.HISTORY.forget("tester")

    def run(*turns):
        calls = []

        class Graph:
            async def astream_events(self, inputs, **kwargs):
                chunks, final, reason = turns[len(calls)]
                calls.append(inputs["messages"])
                meta = {"langgraph_node": "agent"}
                for part in chunks:
                    chunk = AIMessageChunk(content=part) if isinstance(part, str) else part
                    yield dict(event="on_chat_model_stream", metadata=meta, data={"chunk": chunk})
                if final is not None:
                    out = AIMessage(content=final, response_metadata={"finish_reason": reason})
                    yield dict(event="on_chat_model_end", metadata=meta, data={"output": out})

        monkeypatch.setattr(coordinator, "create_react_agent", lambda *a, **k: Graph())

        async def collect():
            payload = {"messages": [{"role": "user", "content": "简单说明"}]}
            stream = bridge._run_stream("answer", "run", payload)
            events = [json.loads(e[6:]) async for e in stream if e.startswith("data: ")]
            replay = [json.loads(e[6:]) async for e in bridge._connect_stream("answer", "")]
            def content(frames):
                return "".join(e["delta"] for e in frames if e["type"] == "TEXT_MESSAGE_CONTENT")
            live = content(events)
            assert content(replay).endswith(live)
            saved = [m["text"] for m in stores.thread_turns("tester", "answer") if m["role"] == "assistant"]
            if events[-1]["type"] == "RUN_FINISHED":
                assert saved == [live]
            else:
                assert not saved
            assert len(calls) == len(turns)
            return live, events[-1]

        return asyncio.run(collect())

    yield run
    bridge.HISTORY.forget("tester")


@pytest.mark.parametrize("suffix", ["第二点。", "第一点。第二点。"])
def test_length_continues_once_without_duplicate(exercise, suffix):
    text, end = exercise((["第一点。"], "第一点。", "length"), ([suffix], suffix, "stop"))
    assert end["type"] == "RUN_FINISHED" and text == "第一点。第二点。"


@pytest.mark.parametrize("turns,notice", [
    ([(["部分"], "部分", "content_filter")], "过滤"),
    ([(["部分"], None, None)], "中断"),
    ([([], None, None)], "中断"),
    ([(["前半"], "另一版", "stop")], "不一致"),
    ([(["前半"], "前半", "length"), (["后半"], "后半", "length")], "长度"),
    ([(["前半"], "前半", "length"), ([], None, None)], "中断"),
    ([(["据[报道]", "(https://example.org"], "据[报道](https://example.org", "stop")], "链接"),
    ([( [AIMessageChunk(content="部分", response_metadata={"finish_reason": "content_filter"})],
        "部分", None)], "过滤"),
])
def test_abnormal_end_is_visible_and_not_saved(exercise, turns, notice):
    text, end = exercise(*turns)
    assert end["type"] == "RUN_ERROR"
    assert notice in end["message"] and notice in text
    assert "https://example.org" not in text


@pytest.mark.parametrize("parts", [[], ["第一点。"], ["第一点。", "第二点。"]])
def test_only_missing_suffix_is_sent(exercise, parts):
    text, end = exercise((parts, "第一点。第二点。", "stop"))
    assert text == "第一点。第二点。" and end["type"] == "RUN_FINISHED"


def test_valid_split_link(exercise):
    parts = ["据[报道]", "(https://example.org", "/a)可知。"]
    text, end = exercise((parts, "".join(parts), "stop"))
    assert text == "".join(parts) and end["type"] == "RUN_FINISHED"
