import asyncio

import pytest
from pydantic import ValidationError

from cortex import config
from cortex.tools import todo, userMemory


def test_memory_rejects_unknown_action_without_deleting_fact(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    fact = {"key": "语言", "value": "中文"}
    asyncio.run(userMemory.ainvoke({"action": "save", **fact}))

    with pytest.raises(ValidationError, match="action"):
        asyncio.run(userMemory.ainvoke({"action": "recall", "key": fact["key"]}))

    assert asyncio.run(userMemory.ainvoke({"action": "list"}))["facts"] == [fact]
    deleted = asyncio.run(userMemory.ainvoke({"action": "delete", "key": fact["key"]}))
    assert deleted["ok"] and deleted["facts"] == []


def test_todo_validates_action_and_status_before_updating(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    created = asyncio.run(todo.ainvoke({"action": "create", "steps": ["检查", "修复"]}))
    assert [step["status"] for step in created["todos"]] == ["in_progress", "pending"]

    with pytest.raises(ValidationError, match="action"):
        asyncio.run(todo.ainvoke({"action": "finish", "index": 1}))
    with pytest.raises(ValidationError, match="status"):
        asyncio.run(todo.ainvoke({"action": "update", "index": 1, "status": "finished"}))

    assert asyncio.run(todo.ainvoke({"action": "list"}))["todos"] == created["todos"]
    result = asyncio.run(todo.ainvoke({"action": "update", "index": 1, "status": "done"}))
    assert result["remaining"] == 1


def test_todo_batch_commits_once_or_leaves_previous_file_untouched(tmp_path, monkeypatch):
    from unittest.mock import Mock
    from cortex import stores

    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    write = Mock(wraps=stores.write_todos)
    monkeypatch.setattr(stores, "write_todos", write)

    def invoke(**kwargs):
        return asyncio.run(todo.ainvoke(kwargs))

    invoke(action="create", steps=["a", "b", "c"], updates=[
        {"index": 1, "status": "done"}, {"index": 2, "status": "in_progress"}])
    write.assert_called_once()
    result = invoke(action="update", updates=[
        {"index": 2, "status": "done"}, {"index": 3, "text": "check", "status": "in_progress"}])
    assert write.call_count == 2 and result["remaining"] == 1
    assert result["todos"][-1] == {"text": "check", "status": "in_progress"}
    for args in [{"action": "create", "steps": ["x", "y"]}, {"action": "update"}]:
        for bad in [{"index": 4, "text": "oops"}, {"index": 1, "status": "done"},
                    {"index": 2}, {"index": 2, "text": "a\nb"}]:
            with pytest.raises(ValueError):
                invoke(**args, updates=[{"index": 1, "text": "changed"}, bad])
    with pytest.raises(ValueError):
        invoke(action="update", index=1, status="done", updates=[{"index": 2, "text": "b"}])
    assert write.call_count == 2 and invoke(action="list")["todos"] == result["todos"]


def test_parallel_todo_updates_preserve_each_change(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)

    async def exercise():
        await todo.ainvoke({"action": "create", "steps": ["a", "b", "c"]})
        await asyncio.gather(*(todo.ainvoke({"action": "update", "index": i, "status": "done"})
                               for i in range(1, 4)))
        assert (await todo.ainvoke({"action": "list"}))["remaining"] == 0

    asyncio.run(exercise())
