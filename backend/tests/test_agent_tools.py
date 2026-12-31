"""Exercise the real graph and tool schemas with scripted, offline model responses."""
import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage
from langchain_core.utils.function_calling import convert_to_openai_tool
from pydantic import ValidationError

from cortex import approval, config, identity, skills, stores
from cortex.agents import coordinator, prompts
from cortex.agents.context_compression import _estimate_tokens
from cortex.tools import coordinator_tools, delegate, exec_tool, present_files, subtasks


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "library.db")
    monkeypatch.setattr(config, "APPROVAL_TOOLS", {"exec"})
    monkeypatch.setattr(config, "QUESTION_TOOLS", {"askUserQuestion"})
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    monkeypatch.setattr(identity, "user_id", lambda: "tester")
    monkeypatch.setattr(identity, "project", lambda: None)


def test_prompt_and_tools_match_workspace(monkeypatch):
    monkeypatch.setattr(identity, "auto_approve", lambda: False)
    monkeypatch.setattr(skills, "available_skills", lambda *_: pytest.fail("unexpected skill scan"))
    stores.save_fact("tester", "region", "personal")
    personal = prompts.build_prompt()
    schemas = [convert_to_openai_tool(t) for t in coordinator_tools()]
    names = {schema["function"]["name"] for schema in schemas}
    assert "region=personal" in personal and "自动授权" not in personal
    assert "project_search" not in personal and "project_search" not in names
    assert "list_skills" in names
    # Approximate regression budget for the plain, first-turn instructions and tool schemas.
    # Previously ~8200 before adding any skills, file references, or conversation.
    tools_json = json.dumps(schemas, separators=(",", ":"), ensure_ascii=False)
    assert _estimate_tokens(personal) + _estimate_tokens(tools_json) < 5500

    monkeypatch.setattr(identity, "auto_approve", lambda: True)
    monkeypatch.setattr(identity, "project", lambda: {"id": "abc", "name": "Team", "notes": "Use examples"})
    stores.save_fact("abc", "region", "shared")
    project = prompts.build_prompt()
    assert "自动授权" in project and "Use examples" in project
    assert "region=shared" in project and "region=personal" not in project
    assert "project_search" in project and "project_search" in {t.name for t in coordinator_tools()}


def test_delegation_and_delivery_schemas(monkeypatch):
    schemas = {t.name: convert_to_openai_tool(t)["function"]["parameters"]["properties"]
               for t in coordinator_tools()}
    tasks = schemas["subtasks"]["tasks"]
    assert tasks["items"]["required"] == ["task"]
    assert (tasks["minItems"], tasks["maxItems"]) == (2, 5)
    assert schemas["present_files"]["items"]["items"]["required"] == ["target"]
    assert "nextWeekday" in schemas["date"]["action"]["enum"]
    assert "screenshot" in schemas["browser"]["action"]["enum"]
    assert all("tool_call_id" not in schemas[name] for name in ("exec", "askUserQuestion"))

    worker = AsyncMock(return_value="done")
    monkeypatch.setattr(delegate, "_run_agent", worker)
    for batch in ([{"task": "a"}], [{"task": "a"}, {"task": " "}], [{"task": "x"}] * 6):
        with pytest.raises(ValidationError):
            asyncio.run(subtasks.ainvoke({"tasks": batch}))
    worker.assert_not_awaited()
    result = asyncio.run(subtasks.ainvoke({"tasks": [{"task": "a"}, {"task": "b"}]}))
    assert [row["task"] for row in result["results"]] == ["a", "b"]
    # Plain "done" is a response, but cannot prove either task succeeded.
    assert not result["ok"]
    assert all(not row["ok"] and row["status"] == "unverified" for row in result["results"])
    with pytest.raises(ValidationError):
        asyncio.run(present_files.ainvoke({"items": [{"target": "  "}]}))


class ScriptedModel(FakeMessagesListChatModel):
    def bind_tools(self, tools, **kwargs):
        return self


def run_calls(monkeypatch, calls, *, empty_first=False, decisions=None):
    responses = [AIMessage(content="", tool_calls=[
        {"id": str(i), "name": name, "args": args} for i, (name, args) in enumerate(calls)
    ])]
    if empty_first:
        responses.append(AIMessage(content=""))
    responses.append(AIMessage(content="done"))
    model = ScriptedModel(responses=responses)
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)

    async def collect():
        events = []
        payload = {"messages": [{"role": "user", "content": "test"}]}
        async for chunk in coordinator.run("thread", "run", payload):
            if not chunk.startswith("data: "):
                continue
            event = json.loads(chunk[6:])
            events.append(event)
            if event["type"] in ("TOOL_APPROVAL_REQUEST", "TOOL_QUESTION_REQUEST"):
                call_id = event["toolCallId"]
                assert approval.resolve("tester", "thread", call_id, decisions[call_id])
        return events

    events = asyncio.run(asyncio.wait_for(collect(), 5))
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    results = [event for event in events if event["type"] == "TOOL_CALL_RESULT"]
    assert sorted(event["toolCallId"] for event in results) == sorted(str(i) for i in range(len(calls)))
    return events, {event["toolCallId"]: event["content"] for event in results}


def test_parallel_results_include_errors_and_survive_empty_answer_recovery(monkeypatch):
    events, results = run_calls(monkeypatch, [
        ("calculator", {"expression": "6 * 7"}),
        ("calculator", {"expression": "1/0"}),
        ("unknown", {}),
        ("todo", {"action": "create", "steps": ["read", "verify"]}),
        ("present_files", {"items": [{"target": "https://example.org"}]}),
        ("write", {"content": "missing path"}),
    ], empty_first=True)
    assert float(json.loads(results["0"])["result"]) == 42
    assert "Division by zero" in results["1"] and "unknown" in results["2"]
    assert "path" in results["5"] and "missing path" not in results["5"]
    update, = [event for event in events if event["type"] == "TODO_UPDATE"]
    assert update["remaining"] == 2 and update["todos"][0]["status"] == "in_progress"
    reply = stores.thread_turns("tester", "thread")[-1]
    assert reply["text"] == "done"
    assert [d["name"] for d in reply["deliveries"]] == ["present_files"]


def test_only_valid_interactive_calls_open_cards(monkeypatch):
    events, results = run_calls(monkeypatch, [
        ("exec", {}),
        ("askUserQuestion", {"question": "Choose", "options": ["one"]}),
        ("exec", {"command": "touch output.txt"}),
        ("askUserQuestion", {"question": "Choose", "options": ["A", "B"]}),
        ("askUserQuestion", {"question": " ", "options": ["A", " "]}),
        ("exec", {"command": " "}),
    ], decisions={"2": False, "3": {"selected": ["A"]}})
    assert [e["toolCallId"] for e in events if e["type"].endswith("_REQUEST")] == ["2", "3"]
    assert "command" in results["0"] and "options" in results["1"]
    assert json.loads(results["2"])["rejected"]
    assert json.loads(results["3"])["selected"] == ["A"]


def test_identical_parallel_calls_keep_distinct_user_decisions(monkeypatch):
    run_command = AsyncMock(return_value={"exitCode": 0})
    monkeypatch.setattr(exec_tool, "exec_in_workspace", run_command)
    command = ("exec", {"command": "touch report.txt"})
    question = ("askUserQuestion", {"question": "Choose", "options": ["A", "B"]})
    _, results = run_calls(monkeypatch, [command, command, question, question], decisions={
        "0": True, "1": False, "2": {"selected": []}, "3": {"selected": [], "custom": "C"},
    })
    run_command.assert_awaited_once_with("tester", "touch report.txt", 20000)
    assert json.loads(results["0"])["exitCode"] == 0
    assert json.loads(results["1"])["rejected"]
    assert not json.loads(results["2"])["answered"]
    assert json.loads(results["3"])["custom"] == "C"


def test_worker_does_not_report_progress_as_success(monkeypatch):
    def model():
        return ScriptedModel(responses=[
            AIMessage(content="Checking…", tool_calls=[
                {"id": "calc", "name": "calculator", "args": {"expression": "2+2"}}]),
            AIMessage(content=""),
        ])

    monkeypatch.setattr(coordinator.llm, "main_model", model)
    batch = [{"task": "one"}, {"task": "two"}]
    results = asyncio.run(subtasks.ainvoke({"tasks": batch}))["results"]
    assert all(not r["ok"] and "未返回最终答复" in r["answer"] for r in results)


def test_approval_is_scoped_single_use_and_expires():
    async def scenario():
        uid, tid, command = "tester", "other-thread", "touch report.txt"
        try:
            approval.register(uid, tid, "first", "exec", {"command": command})
            assert not approval.resolve("someone-else", tid, "first", True)
            assert not approval.resolve(uid, tid, "first", {"selected": ["yes"]})
            assert approval.resolve(uid, tid, "first", True)
            assert not await approval.wait_decision(uid, tid, "first", "touch different.txt")
            assert await approval.wait_decision(uid, tid, "first", command)
            assert not await approval.wait_decision(uid, tid, "first", command)

            approval.register(uid, tid, "slow", "exec", {"command": command})
            assert not await approval.wait_decision(uid, tid, "slow", command, timeout=0.01)
            assert not approval.resolve(uid, tid, "slow", True)

            approval.register(uid, tid, "cancel", "exec", {"command": command})
            waiting = asyncio.create_task(approval.wait_decision(uid, tid, "cancel", command))
            await asyncio.sleep(0)
            assert approval.reject_all(uid, tid) == 1
            assert not await waiting
        finally:
            approval.reject_all(uid, tid)

    asyncio.run(asyncio.wait_for(scenario(), 2))


def test_parallel_reads_keep_both_call_ids_and_only_read_once(monkeypatch):
    from unittest.mock import Mock
    from cortex import files

    files.write_text_file("tester", "doc.md", "version one")
    load = Mock(wraps=files.read_text_file)
    monkeypatch.setattr(files, "read_text_file", load)
    events, results = run_calls(monkeypatch, [("read", {"path": "doc.md"})] * 2)
    assert results["0"] == results["1"] and "version one" in results["0"]
    assert events[-1]["metadata"]["reusedToolCalls"] == 1
    load.assert_called_once()


def test_todo_batch_produces_one_snapshot(monkeypatch):
    events, _ = run_calls(monkeypatch, [("todo", {
        "action": "create", "steps": ["a", "b", "c"],
        "updates": [{"index": 1, "status": "done"}, {"index": 2, "status": "in_progress"}],
    })])
    update, = [e for e in events if e["type"] == "TODO_UPDATE"]
    assert [t["status"] for t in update["todos"]] == ["done", "in_progress", "pending"]
    assert update["remaining"] == 2


def test_coordinator_holds_unverified_delegation(monkeypatch):
    calls = [{"task": "check A"}, {"task": "check B"}]
    main = ScriptedModel(responses=[
        AIMessage(content="", tool_calls=[{"id": "batch", "name": "subtasks", "args": {"tasks": calls}}]),
        AIMessage(content="全部完成"),
    ])
    models = iter([main] + [ScriptedModel(responses=[AIMessage(content="无法完成，缺少文件")]) for _ in calls])
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: next(models))

    async def collect():
        payload = {"messages": [{"role": "user", "content": "并行检查两个子任务"}]}
        return [json.loads(chunk[6:]) async for chunk in coordinator.run("thread", "run", payload)
                if chunk.startswith("data: ")]

    events = asyncio.run(asyncio.wait_for(collect(), 5))
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    text = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    assert "全部完成" not in text and "缺少文件" not in text and "尚未核验" in text, text
    results = [json.loads(e["content"]) for e in events if e["type"] == "TOOL_CALL_RESULT"]
    assert len(results) == 1 and all(r["status"] == "blocked" for r in results[0]["results"])


def test_same_step_coordinator_writes_do_not_clobber(monkeypatch):
    _, results = run_calls(monkeypatch, [
        ("write", {"path": "a.txt", "content": "first"}),
        ("write", {"path": "./a.txt", "content": "second"}),
    ])
    assert sum("artifactId" in r for r in results.values()) == 1, results
    assert sum("冲突" in r for r in results.values()) == 1
