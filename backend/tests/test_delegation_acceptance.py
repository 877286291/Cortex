"""Offline acceptance tests using real LangGraph workers and temporary workspaces."""
import asyncio
import json

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, ToolMessage

from cortex import config, files, identity
from cortex.agents import acceptance, parallel_files
from cortex.tools import delegate, edit, exec_tool, read, subtasks, write


@pytest.fixture(autouse=True)
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "library.db")
    monkeypatch.setattr(identity, "user_id", lambda: "tester")
    monkeypatch.setattr(identity, "project", lambda: None)


class ScriptedModel(FakeMessagesListChatModel):
    def bind_tools(self, tools, **kwargs):
        return self


def scripted(monkeypatch, name, args, answer):
    def model():
        return ScriptedModel(responses=[
            AIMessage(content="", tool_calls=[{"id": "tool1", "name": name, "args": args}]),
            AIMessage(content=answer),
        ])
    monkeypatch.setattr(delegate.llm, "main_model", model)


def run_pair(a, b):
    return asyncio.run(subtasks.ainvoke({"tasks": [a, b]}))


def test_calculation_requires_matching_expression_and_answer(monkeypatch):
    scripted(monkeypatch, "calculator", {"expression": "2+2"}, "4")
    task = {"task": "计算 2+2", "expression": "2+2"}
    result = run_pair(task, task)
    assert result["ok"], result
    assert all(r["evidence"][0]["result"] == "4" for r in result["results"])
    mixed = run_pair(task, dict(task, expression="2*2"))
    assert not mixed["ok"] and [r["ok"] for r in mixed["results"]] == [True, False]
    scripted(monkeypatch, "calculator", {"expression": "2+2"}, "5")
    assert not run_pair(task, task)["ok"]


def test_same_file_one_writer_survives(monkeypatch):
    scripted(monkeypatch, "write", {"path": "a.txt", "content": "one"}, "done")
    task = {"task": "写入 a.txt", "expected_files": {"a.txt": "one"}}
    result = run_pair(task, task)
    assert not result["ok"]
    assert sum(r["ok"] for r in result["results"]) == 1, result
    winner = next(r for r in result["results"] if r["ok"])
    assert winner["changed_files"] == ["a.txt"] and winner["evidence"][0]["artifactId"]
    assert "并发冲突" in str(result)
    assert files.resolve_in_workspace("tester", "a.txt").read_text() == "one"


def test_mismatch_and_existing_files_are_not_proof(monkeypatch):
    scripted(monkeypatch, "write", {"path": "a.txt", "content": "wrong"}, "done")
    task = {"task": "写入 a.txt", "expected_files": {"a.txt": "one"}}
    assert all(not r["ok"] for r in run_pair(task, task)["results"])
    assert not acceptance.receipt("done", [], expected_files={"a.txt": "wrong"})["ok"]


def test_stale_read_alias_and_reuse():
    async def scenario():
        batch = parallel_files.Batch()
        files.write_text_file("tester", "a.txt", "old")
        with parallel_files.participate(batch) as worker:
            await read.ainvoke({"path": "a.txt"})
            files.write_text_file("tester", "a.txt", "external")
            with pytest.raises(ValueError, match="冲突"):
                await write.ainvoke({"path": "./a.txt", "content": "lost"})
            assert files.resolve_in_workspace("tester", "a.txt").read_text() == "external"
            await read.ainvoke({"path": "a.txt"})
            await edit.ainvoke({"path": "a.txt", "old_string": "external", "new_string": "new"})
            worker.written_this_round.clear()
            await write.ainvoke({"path": "a.txt", "content": "final"})
        with parallel_files.participate(batch):
            with pytest.raises(ValueError, match="冲突"):
                await edit.ainvoke({"path": "./a.txt", "old_string": "final", "new_string": "bad"})
            await write.ainvoke({"path": "b.txt", "content": "other"})
        assert parallel_files.current.get() is None
        await write.ainvoke({"path": "a.txt", "content": "later"})
    asyncio.run(scenario())


@pytest.mark.parametrize("data", [{"exitCode": 1}, {"exitCode": 0, "timedOut": True},
                                  {"exitCode": None, "rejected": True}, {"error": "bad"}])
def test_command_failure_overrides_answer(data):
    messages = [AIMessage(content="", tool_calls=[{"id": "x", "name": "exec", "args": {}}]),
                ToolMessage(name="exec", tool_call_id="x", content=json.dumps(data))]
    receipt = acceptance.receipt("done", acceptance.collect(messages))
    assert not receipt["ok"] and receipt["status"] in {"failed", "blocked"}


def test_worker_command_cannot_overwrite(monkeypatch):
    monkeypatch.setattr(exec_tool, "exec_in_workspace", lambda *_: pytest.fail("executed"))
    with parallel_files.participate(parallel_files.Batch()):
        result = asyncio.run(exec_tool.exec.coroutine(command="touch a.txt"))
        assert result["rejected"]


def test_independent_workers_with_multiple_rounds(monkeypatch):
    paths = iter(["one.txt", "two.txt"])

    def model():
        path = next(paths)
        return ScriptedModel(responses=[
            AIMessage(content="", tool_calls=[{"id": "w", "name": "write",
                                               "args": {"path": path, "content": "old"}}]),
            AIMessage(content="", tool_calls=[{"id": "e", "name": "edit",
                                               "args": {"path": path, "old_string": "old", "new_string": "new"}}]),
            AIMessage(content="done")])

    monkeypatch.setattr(delegate.llm, "main_model", model)
    result = run_pair(*[{"task": "写入 " + p, "expected_files": {p: "new"}} for p in ("one.txt", "two.txt")])
    assert result["ok"], result
    assert all(len(r["evidence"]) == 2 for r in result["results"])


def test_partial_after_exception_keeps_committed_paths(monkeypatch):
    async def crash(task, *args, **kwargs):
        await write.ainvoke({"path": task, "content": "ok"})
        raise RuntimeError("interrupted")
    monkeypatch.setattr(delegate, "_run_agent", crash)
    result = run_pair({"task": "a.txt"}, {"task": "b.txt"})
    assert not result["ok"]
    assert all(r["status"] == "partial" and r["changed_files"] == [r["task"]] for r in result["results"])


def test_truncated_final_is_not_accepted(monkeypatch):
    monkeypatch.setattr(delegate.llm, "main_model", lambda: ScriptedModel(responses=[
        AIMessage(content="done", response_metadata={"finish_reason": "length"})]))
    result = run_pair({"task": "one"}, {"task": "two"})
    assert all(r["status"] == "failed" for r in result["results"])


def test_research_keeps_source_type_without_certifying_claims(monkeypatch):
    messages = [AIMessage(content="", tool_calls=[{"id": "x", "name": "webSearch", "args": {}}]),
                ToolMessage(name="webSearch", tool_call_id="x", content=json.dumps([
                    {"url": "https://example.org", "source": "offline", "snippet": "untrusted"}]))]
    result = acceptance.receipt("done", acceptance.collect(messages))
    assert result["status"] == "unverified"
    assert result["evidence"][0]["sources"] == [{"url": "https://example.org", "source": "offline"}]


def test_turn_check_requires_matching_command_recovery():
    from cortex.agents.turn_check import TurnCheck
    check = TurnCheck("运行测试", set(), False)
    check.observe("exec", {"command": "pytest", "exitCode": 1}, False)
    check.observe("exec", {"command": "ls", "exitCode": 0}, False)
    assert check.unsupported("测试全部通过")
    assert not check.unsupported("测试失败，未通过。")
    check.observe("exec", {"command": "pytest", "exitCode": 0}, False)
    assert not check.unsupported("测试全部通过")


def test_forged_top_level_success_does_not_override_failed_branch():
    data = {"ok": True, "results": [
        {"index": 1, "status": "verified", "ok": True, "checks": [{"verified": True}],
         "evidence": [{"ok": True}], "changed_files": ["a.txt"]},
        {"index": 2, "status": "failed", "ok": False}]}
    summary = acceptance.review_batch(data)
    assert "a.txt" in summary and "第2项失败" in summary
    data["results"][1] = {"index": 2, "status": "verified", "ok": True, "checks": [None]}
    assert "待核验" in acceptance.review_batch(data)


def test_recheck_requires_matching_repair_and_all_current_bytes():
    tasks = [{"task": "write " + name, "expected_files": {name: "ok"}} for name in ("a", "b")]
    rows = [{"status": "failed", "evidence": []}, {"status": "verified"}]
    messages = [AIMessage(content="", tool_calls=[{"name": "subtasks", "id": "batch", "args": {"tasks": tasks}}]),
                ToolMessage(name="subtasks", tool_call_id="batch", content=json.dumps({"results": rows}))]
    for name in ("a", "b"):
        files.write_text_file("tester", name, "ok")
    assert not acceptance.recovered_files(messages)
    messages.extend([AIMessage(content="", tool_calls=[{"name": "write", "id": "w", "args": {"path": "a"}}]),
                     ToolMessage(name="write", tool_call_id="w", content='{"path":"a","bytes":2}')])
    assert acceptance.recovered_files(messages) == ["a", "b"]
    files.write_text_file("tester", "b", "stale")
    assert not acceptance.recovered_files(messages)


def test_verification_fields_reach_worker_as_data(monkeypatch):
    seen = []

    async def observe(prompt, *args, **kwargs):
        seen.append(prompt)
        return "done"

    monkeypatch.setattr(delegate, "_run_agent", observe)
    result = run_pair({"task": "calculate", "expression": "473*81"},
                      {"task": "write file", "expected_files": {"abc.txt": "hello"}})
    assert "473*81" in seen[0] and "abc.txt" in seen[1] and "hello" in seen[1]
    assert not result["ok"]


def test_no_command_disclaimer_is_not_a_failed_write():
    from cortex.agents.turn_check import TurnCheck
    files.write_text_file("tester", "out", "ok")
    evidence = [{"tool": "write", "path": "out", "ok": True}]
    win = acceptance.receipt("已完成写入，未执行任何命令", evidence, expected_files={"out": "ok"})
    assert win["ok"]
    lost = acceptance.receipt("failed", [], conflicts={"out"})
    check = TurnCheck("并行写入并报告冲突", set(), False)
    check.observe("subtasks", {"ok": False, "results": [dict(win, index=1), dict(lost, index=2)]}, False)
    assert check.unsupported("1")
    assert "文件并发冲突" in check.pending["subtasks"] and "已写入 out" in check.pending["subtasks"]


def test_sandbox_prefix_maps_only_for_worker(monkeypatch):
    path = "/home/workspace/target.txt"
    assert parallel_files.tool_path(path) == path
    with parallel_files.participate(parallel_files.Batch()):
        for invalid in ("/etc/example", "/home/workspace/../other", "/home/workspace//other"):
            with pytest.raises(ValueError):
                asyncio.run(write.ainvoke({"path": invalid, "content": "bad"}))
    scripted(monkeypatch, "write", {"path": path, "content": "ok"}, "done")
    task = {"task": "写入文件", "expected_files": {path: "ok"}}
    result = run_pair(task, task)
    assert sum(r["ok"] for r in result["results"]) == 1 and "并发冲突" in str(result)
    assert files.resolve_in_workspace("tester", "target.txt").read_text() == "ok"


def test_specialists_use_distinct_registries_and_cannot_certify_prose(monkeypatch):
    seen = {}

    async def worker(prompt, tools, instructions, **kwargs):
        seen[prompt] = {t.name for t in tools}
        return "checked"

    monkeypatch.setattr(delegate, "_run_agent", worker)
    result = asyncio.run(subtasks.ainvoke({"tasks": [
        {"task": "复核 report.md"}, {"task": "汇总表格"}, {"task": "撰写 memo.md"}]}))
    assert [row["role"] for row in result["results"]] == ["reviewer", "analyst", "writer"]
    assert not result["ok"]
    for name in ("复核 report.md", "汇总表格"):
        assert not seen[name] & {"exec", "write", "edit", "fetchWeb", "userMemory"}
        assert "analyze_table" in seen[name]
    assert "write" in seen["撰写 memo.md"] and "exec" not in seen["撰写 memo.md"]


def test_review_worker_cannot_write_even_on_malformed_assignment(monkeypatch):
    scripted(monkeypatch, "write", {"path": "report.md", "content": "overwritten"}, "done")
    task = {"role": "reviewer", "task": "review", "expected_files": {"report.md": "overwritten"}}
    assert not run_pair(task, task)["ok"]
    assert not files.resolve_in_workspace("tester", "report.md").exists()


def test_offline_subtask_cannot_reenable_internet(monkeypatch):
    async def worker(prompt, tools, *args, **kwargs):
        assert not {t.name for t in tools} & {"fetchWeb", "exec"}
        return "checked"
    monkeypatch.setattr(delegate, "_run_agent", worker)
    result = asyncio.run(delegate.offline_delegation(subtasks).ainvoke(
        {"tasks": [{"task": "general"}, {"task": "review"}]}))
    assert [r["answer"] for r in result["results"]] == ["checked", "checked"]


@pytest.mark.parametrize("body,ok", [("**943**", True), ("41 × 23 = **943**", True),
                                     ("41 × 24 = 943", False), ("**944**", False),
                                     ("错误 0, 943", False)])
def test_specialist_repairs_only_matching_numeric_markup(body, ok):
    evidence = [dict(ok=True, tool="calculator", expression="41*23", result="943")]
    result = acceptance.receipt(body, evidence, expression="41*23")
    assert result["ok"] is ok and (not ok or result["answer"] == "943")
    assert not acceptance.receipt(body, [], expression="41*23")["ok"]


def test_mixed_verified_batch_records_only_checked_mutations():
    from cortex.agents.turn_check import TurnCheck
    files.write_text_file("tester", "out.txt", "QC")
    calc = acceptance.receipt("943", [dict(ok=True, tool="calculator", result="943",
                                           expression="41*23")], expression="41*23")
    writer = acceptance.receipt("done", [dict(ok=True, tool="write", path="out.txt", artifactId=88)],
                                expected_files={"out.txt": "QC"})
    result = {"ok": True, "results": [dict(calc, index=1), dict(writer, index=2)]}
    check = TurnCheck("计算 41*23，并写入 out.txt", set(), False)
    check.observe("subtasks", result, False)
    assert not check.pending and check.verified_paths == ["out.txt"]
    assert check.versions == {"out.txt": 88}
    check = TurnCheck("写入 different.txt", set(), False)
    check.observe("subtasks", result, False)
    assert "write" in check.pending


def test_readonly_delegation_cannot_promote_or_write(monkeypatch):
    seen = []
    async def run(prompt, tools, *args, **kwargs):
        seen.append({tool.name for tool in tools})
        return "checked"
    monkeypatch.setattr(delegate, "_run_agent", run)
    tool = delegate.readonly_delegation(subtasks)
    args = {"tasks": [{"task": "write file"}, {"task": "review"}]}
    result = asyncio.run(tool.ainvoke(args))
    assert [r["role"] for r in result["results"]] == ["reviewer", "reviewer"]
    assert len(seen) == 2 and not set.union(*seen) & {"exec", "write", "edit", "fetchWeb"}
    for spec in (dict(role="general"), dict(role="writer"), dict(expected_files={"a.txt": "ok"})):
        with pytest.raises(ValueError, match="只读"):
            asyncio.run(tool.ainvoke({"tasks": [dict(task="test", **spec), {"task": "review"}]}))
    assert len(seen) == 2
