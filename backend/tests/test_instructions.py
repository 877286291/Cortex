import asyncio
import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from cortex import config, identity, stores
from cortex.agents import coordinator, instructions as rules
from cortex.tools import delegate

PROJECT = "proj-" + "a" * 32


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "workspaces")
    monkeypatch.setattr(config, "SYSTEM_RULES", tmp_path / "SYSTEM.md")
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)
    monkeypatch.setattr(identity, "user_id", lambda: "alice")
    monkeypatch.setattr(identity, "project", lambda: None)
    monkeypatch.setattr(identity, "scheduled", lambda: False)


def write(path, content):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(content)


def workspace(path, content, uid="alice"):
    write(config.WORKSPACE_BASE / uid / path, content)


def project(monkeypatch, access="standard"):
    monkeypatch.setattr(identity, "project", lambda: dict(
        id=PROJECT, settings={"access": access}, name="A", notes="PROJECT_NOTES"))


def run(text, thread="one"):
    async def collect():
        payload = {"messages": [dict(role="user", content=text)]}
        return [json.loads(c[6:]) async for c in coordinator.run(thread, "test", payload)
                if c.startswith("data: ")]
    events = asyncio.run(collect())
    if events[-1]["type"] == "RUN_ERROR":
        return events[-1]["message"]
    assert events[0]["type"] == "RUN_STARTED" and events[-1]["type"] == "RUN_FINISHED"
    return "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")


def capture(monkeypatch, *outputs):
    seen = []

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            return self

        async def _agenerate(self, messages, **kwargs):
            seen.append(messages[0].content)
            return self._generate(messages, **kwargs)

    model = Model(responses=list(outputs) or [AIMessage(content="ok")])
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)
    return seen


def test_layers_and_latest_user_override(monkeypatch):
    write(config.SYSTEM_RULES, "SYSTEM_ONLY")
    workspace("AGENTS.md", "USER_ONLY")
    workspace("AGENTS.md", "OTHER_USER", "bob")
    project(monkeypatch)
    for folder, value in [("", "PROJECT_ONLY"), ("src/", "PARENT_ONLY"), ("src/ui/", "CHILD_ONLY"),
                          ("other/", "OTHER_FOLDER"), ("uploads/", "ATTACHMENT_RULE")]:
        workspace(folder + "AGENTS.md", value, PROJECT)
    workspace("src/ui/main.py", "print(1)", PROJECT)
    seen = capture(monkeypatch)
    assert run("请看看 @src/ui/main.py") == "ok"
    system = seen[0]
    assert "PROJECT_NOTES" in system and "本轮用户明确要求优先" in system
    expected = ["SYSTEM_ONLY", "USER_ONLY", "PROJECT_ONLY", "PARENT_ONLY", "CHILD_ONLY"]
    assert [system.index(x) for x in expected] == sorted(system.index(x) for x in expected)
    assert all(x not in system for x in ["OTHER_USER", "OTHER_FOLDER", "ATTACHMENT_RULE"])
    assert run("普通问题", "two") == "ok"
    assert "CHILD_ONLY" not in seen[-1]
    assert "SYSTEM_ONLY" not in run("/rules")


def test_tool_discovers_nested_path(monkeypatch):
    workspace("nested/AGENTS.md", "LATE_RULE")
    workspace("nested/a.txt", "资料")
    seen = capture(monkeypatch, AIMessage(content="", tool_calls=[
        dict(id="read", name="read", args={"path": "nested/a.txt"})]), AIMessage(content="ok"))
    assert run("请读取一份材料") == "ok"
    assert "LATE_RULE" not in seen[0] and "LATE_RULE" in seen[-1]


def test_delegation(monkeypatch):
    workspace("lib/AGENTS.md", "WORKER_RULE")
    seen = capture(monkeypatch)
    assert asyncio.run(delegate._run_agent("look at lib/file", [], "worker")) == "ok"
    assert "WORKER_RULE" in seen[0]


def test_command_persists_without_model_and_keeps_memory_separate(monkeypatch):
    seen = capture(monkeypatch)
    assert "添加" in run("记住，以后部署只保留一个旧镜像")
    assert "已有" in run("/rules add 以后部署只保留一个旧镜像")
    assert "只保留一个旧镜像" in run("/rules")
    assert not seen and not stores.read_facts_sync("alice")
    assert run("检查部署", "two") == "ok"
    assert "只保留一个旧镜像" in seen[0]
    assert "移除" in run("/rules remove 以后部署只保留一个旧镜像")
    assert run("检查部署", "three") == "ok"
    assert "只保留一个旧镜像" not in seen[-1]


def test_scoped_changes(monkeypatch):
    project(monkeypatch)
    assert "项目" in run("/rules add 项目要求")
    assert "添加" in run('/rules add @"src/ui test" 页面要求')
    assert "页面要求" in run('/rules show @"src/ui test"')
    assert "页面要求" not in run("/rules")
    assert not (config.WORKSPACE_BASE / "alice" / "AGENTS.md").exists()
    assert (config.WORKSPACE_BASE / PROJECT / "AGENTS.md").read_text() == "- 项目要求\n"


@pytest.mark.parametrize("text", ["记住我的名字", "请记住以后叫我小张", "解释 /rules add 示例",
                                  "记住，以后需要吗？", "记住，以后读 @uploads/file", "以后都写中文"])
def test_not_standalone(text):
    assert rules.command(text) is None


@pytest.mark.parametrize("path", ["../bob", "/tmp", ".skills", "uploads", "src/../x", "a\\b"])
def test_blocked_path(path):
    with pytest.raises(ValueError):
        rules.manage("add", path, "wrong")


def test_access(monkeypatch):
    project(monkeypatch, "readonly")
    assert "只读" in run("/rules add 不能保存")
    project(monkeypatch)
    monkeypatch.setattr(identity, "scheduled", lambda: True)
    assert "定时任务" in run("/rules add 不能保存")
    assert not (config.WORKSPACE_BASE / PROJECT / "AGENTS.md").exists()


def test_no_symlinks_uploads_or_oversize(tmp_path):
    secret = tmp_path / "secret"
    write(secret, "SECRET_DATA")
    workspace("uploads/AGENTS.md", "ATTACHMENT")
    root = config.WORKSPACE_BASE / "alice"
    (root / "AGENTS.md").symlink_to(secret)
    (root / "link").symlink_to(tmp_path)
    write(tmp_path / "AGENTS.md", "SECRET_DATA")
    workspace("big/AGENTS.md", "SECRET_DATA" * 2000)
    content = rules.Instructions("link/file uploads/file big/file").apply([SystemMessage(content="s")])[0].content
    assert "SECRET_DATA" not in content and "ATTACHMENT" not in content
    with pytest.raises(OSError):
        rules.manage("add", "", "wrong")
    assert secret.read_text() == "SECRET_DATA"


def test_concurrent_edits_preserve_manual_markdown():
    workspace("AGENTS.md", "# 标题\n原有段落")
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda i: rules.manage("add", "", str(i)), range(12)))
    text = (config.WORKSPACE_BASE / "alice" / "AGENTS.md").read_text()
    assert text.startswith("# 标题\n原有段落\n") and text.count("- ") == 12


def test_unknown_directory_is_checked_before_first_mutation(monkeypatch):
    workspace("hidden/AGENTS.md", "NO_WRITES")
    seen = capture(monkeypatch, AIMessage(content="", tool_calls=[
        dict(id="write", name="write", args={"path": "hidden/result.txt", "content": "test"})]),
        AIMessage(content="目录规则禁止写入。"))
    assert run("保存一份报告") == "目录规则禁止写入。"
    assert "NO_WRITES" in seen[-1]
    assert not (config.WORKSPACE_BASE / "alice/hidden/result.txt").exists()
