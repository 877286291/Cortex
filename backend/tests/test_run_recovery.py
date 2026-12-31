import asyncio
import json
import threading
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk

from cortex import agui_bridge as bridge, background_runs as runs, config, identity, stores, task_store
from cortex.agents import coordinator
from cortex.agui_replay import _assistant_turn_frames


@pytest.fixture(autouse=True)
def journal(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    task_store.initialize()


def test_repeated_questions_keep_whole_turns():
    for thread in ("one", "two"):
        for answer in ("A", "B"):
            stores.record_conversation("alice", thread, "继续", answer)
        assert [t["text"] for t in stores.thread_turns("alice", thread)] == ["继续", "A", "继续", "B"]


def test_redelivered_message_id_is_scoped_to_one_conversation():
    for thread in ("one", "two"):
        for mid in ("u1", "u1", "u2"):
            stores.record_conversation("alice", thread, "继续", mid, message_id=mid)
        turns = stores.thread_turns("alice", thread)
        assert [t["text"] for t in turns] == ["继续", "u1", "继续", "u2"]
        assert [t["messageId"] for t in turns if t["role"] == "user"] == ["u1", "u2"]


@pytest.fixture
def chat(monkeypatch):
    class Model:
        async def astream_events(self, *args, **kwargs):
            text = identity.run_id()
            metadata = {"langgraph_node": "agent"}
            yield dict(event="on_chat_model_stream", metadata=metadata,
                       data={"chunk": AIMessageChunk(content=text)})
            if text == "partial":
                await asyncio.Event().wait()
            yield dict(event="on_chat_model_end", metadata=metadata,
                       data={"output": AIMessage(content=text)})

    monkeypatch.setattr(coordinator, "build_prompt", lambda *_: "test")
    monkeypatch.setattr(coordinator, "_skill_note", lambda *_: "")
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: None)
    monkeypatch.setattr(coordinator, "create_react_agent", lambda *args, **kwargs: Model())
    bridge.HISTORY.forget("alice")

    def start(run_id, messages, regenerate=False, **fields):
        identity.set_identity("alice", "Alice", True)
        return runs.start("alice", "chat", run_id, {"messages": messages, "regenerate": regenerate, **fields},
                          bridge._run_stream)

    yield start
    bridge.HISTORY.forget("alice")


async def replay_text(stream=None):
    events = [json.loads(chunk[6:]) async for chunk in (stream or bridge._connect_stream("chat", ""))
              if chunk.startswith("data: ")]
    return [event["delta"] for event in events if event["type"] == "TEXT_MESSAGE_CONTENT"]


@pytest.mark.parametrize(("second", "ids"), [("Q2", True), ("Q1", True), ("Q1", False)])
def test_stopped_turn_retry_keeps_the_previous_answer_on_attach_and_replay(chat, second, ids):
    async def scenario():
        first = [{"role": "user", "id": "u1", "content": "Q1"}]
        followup = first + [{"role": "assistant", "content": "A1"},
                            {"role": "user", "id": "u2", "content": second}]
        if not ids:
            first[0].pop("id")
            followup[-1].pop("id")
        await chat("A1", first).worker
        partial = chat("partial", followup)
        async for chunk in partial.stream():
            if "TEXT_MESSAGE_CONTENT" in chunk:
                partial.stop()
        assert partial.status == "cancelled"
        retry = chat("A2", followup, regenerate=True)
        expected = ["Q1", "A1", second, "A2"]
        assert await replay_text(retry.stream(replay=True)) == expected
        assert await replay_text() == expected
        bridge.HISTORY.forget("alice")
        assert await replay_text() == expected
        await chat("A3", followup, regenerate=True).worker
        assert await replay_text() == ["Q1", "A1", second, "A3"]
        bridge.HISTORY.forget("alice")
        assert await replay_text() == ["Q1", "A1", second, "A3"]

    asyncio.run(asyncio.wait_for(scenario(), 5))


def test_legacy_question_can_be_retried_by_client_with_a_message_id(chat):
    stores.record_conversation("alice", "chat", "Q", "old")

    async def scenario():
        job = chat("new", [{"id": "u1", "role": "user", "content": "Q"}], regenerate=True)
        assert await replay_text(job.stream(replay=True)) == ["Q", "new"]
        assert await replay_text() == ["Q", "new"]
        bridge.HISTORY.forget("alice")
        assert await replay_text() == ["Q", "new"]

    asyncio.run(asyncio.wait_for(scenario(), 5))


@pytest.mark.parametrize(("write_error", "status", "answer"), [
    (False, "completed", "new"),
    (True, "failed", "old"),
])
def test_stop_during_commit_waits_for_storage_outcome(chat, monkeypatch, write_error, status, answer):
    # Legacy records and callers need not have a message ID.
    stores.record_conversation("alice", "chat", "Q", "old")
    writing, release = threading.Event(), threading.Event()
    atomic_write = stores._atomic_write_text

    def delayed_write(path, text):
        writing.set()
        assert release.wait(3)
        if write_error:
            raise OSError("disk full")
        atomic_write(path, text)

    monkeypatch.setattr(stores, "_atomic_write_text", delayed_write)

    async def scenario():
        job = chat("new", [{"role": "user", "content": "Q"}], regenerate=True)
        try:
            assert await asyncio.to_thread(writing.wait, 2)
            for _ in range(2):
                job.stop()
                await asyncio.sleep(0)
        finally:
            release.set()
        await job.worker
        assert job.status == status
        assert task_store.history("alice")[0]["status"] == status
        assert await replay_text() == ["Q", answer]
        bridge.HISTORY.forget("alice")
        assert await replay_text() == ["Q", answer]

    asyncio.run(asyncio.wait_for(scenario(), 6))


@pytest.mark.parametrize("terminal", [
    {"type": "RUN_ERROR", "message": "failed"},
    {"type": "RUN_FINISHED", "outcome": {"type": "cancelled"}},
])
def test_regeneration_preserves_previous_run(monkeypatch, terminal):
    history = bridge.ThreadHistory()
    monkeypatch.setattr(bridge, "HISTORY", history)
    monkeypatch.setattr(bridge, "_seed_history_from_store", AsyncMock())
    old = [{"type": "RUN_STARTED"}, {"type": "RUN_FINISHED"}]
    history.append(bridge.history_key("thread"), old)

    async def run(*args):
        yield bridge.frame({"type": "RUN_STARTED"})
        yield bridge.frame(terminal)

    async def collect():
        return [chunk async for chunk in bridge._run_stream("thread", "new", {"regenerate": True})]

    monkeypatch.setattr(bridge, "run_agent", run)
    asyncio.run(collect())
    assert history.get(bridge.history_key("thread")) == old


def test_replace_persists_answer_and_deliveries(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    stores.record_conversation("user1", "one", "first question", "old answer")
    stores.record_conversation("user1", "two", "second question", "other")
    delivery = {"name": "present_files", "content": '{"kind":"present_files","items":[]}'}
    stores.record_conversation("user1", "one", "first question", "new answer",
                               replace=True, deliveries=[delivery])
    turns = stores.thread_turns("user1", "one")
    assert [t["text"] for t in turns] == ["first question", "new answer"]
    assert stores.thread_turns("user1", "two")[-1]["text"] == "other"
    frames = _assistant_turn_frames("m", turns[-1], "one")
    assert any(f.get("content") == delivery["content"] for f in frames)


def test_background_reconnect_and_isolation(monkeypatch):
    monkeypatch.setattr(runs, "_seed_history_from_store", AsyncMock())

    async def scenario():
        uid = identity.user_id()
        gate = asyncio.Event()
        body = {"messages": [{"role": "user", "content": "demo"}]}

        async def source(*args):
            yield bridge.frame({"type": "RUN_STARTED", "runId": "test"})
            yield bridge.frame({"type": "TOOL_APPROVAL_REQUEST"})
            await gate.wait()
            yield bridge.frame({"type": "RUN_FINISHED"})

        run = runs.start(uid, "live", "test", body, source)
        first = run.stream()
        assert "RUN_STARTED" in await anext(first)
        await first.aclose()
        assert run.status == "waiting"
        with pytest.raises(ValueError):
            runs.start(uid, "live", "other", body, source)
        other = runs.start("another", "live", "second", body, source)
        await other.ready.wait()
        other.worker.cancel()
        await other.worker
        assert other.status == "cancelled"
        assert (uid, "live") in runs.active
        second = run.stream(replay=True)
        assert "TEXT_MESSAGE_START" in await anext(second)
        gate.set()
        chunks = [chunk async for chunk in second]
        assert sum("RUN_STARTED" in chunk for chunk in chunks) == 1
        assert "RUN_FINISHED" in chunks[-1]
        assert run.status == "completed"
        assert (uid, "live") not in runs.active
        monkeypatch.setattr(bridge, "resolve_identity", AsyncMock(return_value=(uid, "", True)))
        response = await bridge.tasks_list(None)
        assert [item["runId"] for item in json.loads(response.body)["tasks"]] == ["test"]

    asyncio.run(scenario())


def test_retry_unrecorded_question_preserves_previous_answer(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    stores.record_conversation("user2", "t", "older", "keep")
    stores.record_conversation("user2", "t", "unrecorded", "retry", replace=True)
    assert [e["text"] for e in stores.thread_turns("user2", "t")] == [
        "older", "keep", "unrecorded", "retry",
    ]


def test_http_stream_rejoins_after_reader_closed(monkeypatch, tmp_path):
    from starlette.requests import Request

    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(bridge, "resolve_identity", AsyncMock(return_value=("test-user", "Test", True)))

    async def post(method, **extra):
        payload = {"method": method, "body": {"threadId": "demo-job", "runId": "job", **extra}}
        request = Request({"type": "http", "headers": [(b"content-type", b"application/json")]},
                          AsyncMock(return_value={"type": "http.request", "body": json.dumps(payload).encode()}))
        return await bridge.copilotkit(request)

    async def scenario():
        release = asyncio.Event()

        async def agent(*args):
            yield bridge.frame({"type": "RUN_STARTED", "runId": "job"})
            await release.wait()
            yield bridge.frame({"type": "RUN_FINISHED", "runId": "job"})

        monkeypatch.setattr(bridge, "run_agent", agent)
        response = await post("agent/run", messages=[{"role": "user", "content": "work"}])
        assert "RUN_STARTED" in await anext(response.body_iterator)
        await response.body_iterator.aclose()
        assert (await post("agent/run")).status_code == 409
        replay = (await post("agent/connect")).body_iterator
        assert "TEXT_MESSAGE_START" in await anext(replay)
        release.set()
        data = "".join([s async for s in replay])
        assert "RUN_ATTACHED" in data and data.count("RUN_FINISHED") == 1
        await runs.forget("test-user", "demo-job")
        assert not bridge.HISTORY.get(bridge.history_key("demo-job"))
        assert not any(t["threadId"] == "demo-job" for t in task_store.history("test-user"))

    asyncio.run(asyncio.wait_for(scenario(), timeout=5))


def test_restart_recovers_queue_but_does_not_repeat_started_tools(monkeypatch):
    monkeypatch.setattr(config, "TASK_CONCURRENCY", 1)
    monkeypatch.setattr(runs, "_seed_history_from_store", AsyncMock())

    async def scenario():
        started = asyncio.Event()
        calls = []

        async def source(thread, run, body):
            calls.append((thread, identity.user_id()))
            if thread == "busy":
                yield bridge.frame({"type": "TOOL_CALL_START", "toolCallName": "write"})
                started.set()
                await asyncio.Event().wait()
            yield bridge.frame({"type": "RUN_FINISHED"})

        identity.set_identity("alice", "Alice", True)
        async with runs.scheduler(source):
            runs.start("alice", "busy", "1", {}, source)
            await started.wait()
            waiting = runs.start("alice", "queued", "2", {}, source)
            await waiting.ready.wait()
            assert waiting.status == "queued"
        async with runs.scheduler(source):
            await runs.active["alice", "queued"].worker
        async with runs.scheduler(source):
            assert not runs.active
        assert calls == [("busy", "alice"), ("queued", "alice")]
        records = {t["threadId"]: t for t in task_store.history("alice")}
        assert records["busy"]["status"] == "interrupted"
        assert records["busy"]["timeline"][-1]["label"] == "调用 write"
        assert records["queued"]["status"] == "completed"
        assert not task_store.history("bob")
        task_store.acknowledge("bob", "busy", "1")
        assert len(task_store.history("alice", True)) == 2
        task_store.acknowledge("alice", "busy", "1")
        assert len(task_store.history("alice", True)) == 1
        with task_store.connection() as db:
            assert not db.execute("SELECT 1 FROM jobs WHERE request IS NOT NULL").fetchone()

    asyncio.run(asyncio.wait_for(scenario(), 5))


def test_paused_queue_survives_restart_and_can_stop(monkeypatch):
    monkeypatch.setattr(config, "TASK_CONCURRENCY", 1)

    async def scenario():
        calls = []

        async def source(thread, run, body):
            calls.append(thread)
            yield bridge.frame({"type": "RUN_FINISHED"})

        identity.set_identity("alice", "Alice", True)
        body = {"messages": [{"role": "user", "content": "完整提示词" * 70}]}
        async with runs.scheduler(source):
            job = runs.start("alice", "hold", "one", body, source)
            job.control("pause")
            await job.ready.wait()
            assert job.status == "paused"
            await runs.start("alice", "other", "two", body, source).worker
        async with runs.scheduler(source):
            job = runs.active["alice", "hold"]
            await job.ready.wait()
            assert job.status == "paused"
            job.control("stop")
            await job.worker
            assert job.status == "cancelled"
        assert calls == ["other"]
        assert task_store.retry_prompt("alice", "hold", "one") == body["messages"][0]["content"]
        assert not task_store.retry_prompt("alice", "other", "two")
        assert not task_store.retry_prompt("bob", "hold", "one")
        await runs.forget("alice", "hold")
        assert not task_store.retry_prompt("alice", "hold", "one")

    asyncio.run(asyncio.wait_for(scenario(), 5))


def test_running_pause_releases_slot_and_does_not_repeat_steps(monkeypatch):
    monkeypatch.setattr(config, "TASK_CONCURRENCY", 1)

    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def source(thread, run, body):
            calls.append(thread)
            if thread == "pause":
                entered.set()
                await release.wait()
                await asyncio.gather(runs.checkpoint(), runs.checkpoint())
                calls.append("continued")
            yield bridge.frame({"type": "RUN_FINISHED"})

        identity.set_identity("alice", "Alice", True)
        async with runs.scheduler(source):
            job = runs.start("alice", "pause", "one", {}, source)
            await entered.wait()
            job.control("pause")
            assert job.status == "pausing"
            release.set()
            await runs.start("alice", "next", "two", {}, source).worker
            assert job.status == "paused"
            assert calls == ["pause", "next"]
            job.control("resume")
            await job.worker
            assert job.status == "completed"
            assert calls == ["pause", "next", "continued"]

    asyncio.run(asyncio.wait_for(scenario(), 5))


def test_graph_pauses_before_tool_dispatch(monkeypatch, tmp_path):
    from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
    started, release = asyncio.Event(), asyncio.Event()

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, *args, **kwargs):
            return self

        async def _agenerate(self, *args, **kwargs):
            started.set()
            await release.wait()
            return await super()._agenerate(*args, **kwargs)

    model = Model(responses=[AIMessage(content="", tool_calls=[
        {"name": "write", "args": {"path": "pause.md", "content": "done"}, "id": "write1"}
    ]), AIMessage(content="done")])
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "artifacts.db")
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)

    async def scenario():
        identity.set_identity("alice", "Alice", True)
        body = {"messages": [{"role": "user", "content": "write pause.md"}]}
        async with runs.scheduler(coordinator.run):
            job = runs.start("alice", "graph", "g", body, coordinator.run)
            await started.wait()
            job.control("pause")
            release.set()
            while job.status == "pausing":
                await asyncio.sleep(.01)
            assert job.status == "paused"
            path = config.WORKSPACE_BASE / "alice/pause.md"
            assert not path.exists()
            job.control("resume")
            await job.worker
            assert job.status == "completed" and path.read_text() == "done"

    asyncio.run(asyncio.wait_for(scenario(), 6))


def test_task_controls_check_owner_and_run_id(monkeypatch):
    from starlette.requests import Request

    async def post(uid, action, run="current"):
        monkeypatch.setattr(bridge, "resolve_identity", AsyncMock(return_value=(uid, uid, True)))
        body = json.dumps({"threadId": "job", "runId": run, "action": action}).encode()
        request = Request({"type": "http", "headers": []},
                          AsyncMock(return_value={"type": "http.request", "body": body}))
        return await bridge.control_task(request)

    async def source(*args):
        yield bridge.frame({"type": "RUN_STARTED"})
        await asyncio.Event().wait()

    async def scenario():
        identity.set_identity("alice", "Alice", True)
        async with runs.scheduler(source):
            job = runs.start("alice", "job", "current", {"messages": [{"role": "user", "content": "draft"}]}, source)
            await job.ready.wait()
            assert (await post("bob", "stop")).status_code == 404
            assert (await post("alice", "stop", "stale")).status_code == 404
            assert not job.stopping
            assert (await post("alice", "stop"))["status"] == "cancelled"
            assert (await post("bob", "retry")).status_code == 404
            assert json.loads((await post("alice", "retry")).body)["prompt"] == "draft"

    asyncio.run(asyncio.wait_for(scenario(), 5))

@pytest.mark.parametrize("legacy", [False, True])
def test_regenerate_middle_answer_keeps_later_turns_on_attach_and_restart(chat, legacy):
    async def scenario():
        questions = []
        for i in range(3):
            mid = f"hist-{2*i+1}" if legacy else f"u{i}"
            questions.append({"role": "user", "content": "继续", "id": mid})
            stores.record_conversation("alice", "chat", "继续", f"A{i}", message_id=None if legacy else mid)
        job = chat("new", questions[:2], regenerate=True, regenerateBefore=questions[2]["id"])
        expected = ["继续", "A0", "继续", "new", "继续", "A2"]
        assert await replay_text(job.stream(replay=True)) == expected
        assert await replay_text() == expected
        bridge.HISTORY.forget("alice")
        assert await replay_text() == expected
        stale = chat("wrong", questions[:1], regenerate=True, regenerateBefore=questions[2]["id"])
        await stale.worker
        assert stale.status == "failed"
        assert await replay_text() == expected

    asyncio.run(asyncio.wait_for(scenario(), 6))


def test_restart_continues_at_next_model_round_without_replaying_read(monkeypatch):
    from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
    from langchain_core.messages import ToolMessage
    started = asyncio.Event()
    calls = []

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, *args, **kwargs):
            return self

        async def _agenerate(self, messages, *args, **kwargs):
            calls.append(messages[-1])
            if len(calls) == 2:
                started.set()
                await asyncio.Event().wait()
            return await super()._agenerate(messages, *args, **kwargs)

    model = Model(responses=[AIMessage(content="", tool_calls=[
        {"name": "read", "args": {"path": "value.txt"}, "id": "r"}]), AIMessage(content="42")])
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    root = config.WORKSPACE_BASE / "alice"
    root.mkdir(parents=True)
    (root / "value.txt").write_text("private-marker 42")

    async def scenario():
        identity.set_identity("alice", "Alice", True)
        body = {"messages": [{"role": "user", "content": "读取 value.txt 中的数字"}], "autoApprove": True}
        async with runs.scheduler(coordinator.run):
            job = runs.start("alice", "resume", "a", body, coordinator.run)
            await started.wait()
            assert job.recovery, (job.original, job.timeline)
        with task_store.connection() as db:
            request = db.execute("SELECT request FROM jobs").fetchone()[0]
            assert request and "private-marker" not in request
        async with runs.scheduler(coordinator.run):
            restored = runs.active["alice", "resume"]
            await restored.worker
            assert restored.status == "completed"
            assert len(calls) == 3 and isinstance(calls[-1], ToolMessage)
            assert "private-marker" in calls[-1].content
            assert not any('"type": "TOOL_CALL_START"' in chunk for chunk in restored.chunks)
            assert not any('"autoApprove": true' in chunk for chunk in restored.chunks)
        assert len(stores.thread_turns("alice", "resume")) == 2
        with task_store.connection() as db:
            assert db.execute("SELECT request FROM jobs").fetchone()[0] is None
    asyncio.run(asyncio.wait_for(scenario(), 8))


def test_recovery_invalidated_before_mutation(monkeypatch, tmp_path):
    from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
    from cortex import files
    observed = []

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, *args, **kwargs):
            return self

    model = Model(responses=[AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": name}])
                             for name, args in [("calculator", {"expression": "3+4"}),
                                                ("write", {"path": "out.txt", "content": "7"})]]
                            + [AIMessage(content="saved")])
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "art.db")
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    original = files.write_text_file

    def checked(*args, **kwargs):
        with task_store.connection() as db:
            observed.append(db.execute("SELECT request FROM jobs").fetchone()[0])
        return original(*args, **kwargs)

    monkeypatch.setattr(files, "write_text_file", checked)

    async def scenario():
        identity.set_identity("alice", "Alice", True)
        async with runs.scheduler(coordinator.run):
            job = runs.start("alice", "once", "a", {"messages": [
                {"role": "user", "content": "计算 3+4 写入 out.txt"}]}, coordinator.run)
            await job.worker
            assert observed == [None] and job.status == "completed"

    asyncio.run(asyncio.wait_for(scenario(), 6))
