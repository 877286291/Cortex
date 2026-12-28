import json
from unittest.mock import Mock

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.utils.function_calling import convert_to_openai_tool

from cortex import identity
from cortex.agents.tool_context import compact_schema, routed_model, selected_names
from cortex.agents.tool_results import model_messages
from cortex.tools import coordinator_tools, delegate


def test_wire_schemas_preserve_tool_contract(monkeypatch):
    monkeypatch.setattr(identity, "project", lambda: {"id": "one"})
    tools = coordinator_tools()
    original = [convert_to_openai_tool(t) for t in tools]
    wire = [compact_schema(t) for t in tools]
    assert len(json.dumps(wire)) < len(json.dumps(original)) * 0.85
    for before, after in zip(original, wire):
        a = before["function"]["parameters"]
        b = after["function"]["parameters"]
        assert set(a["properties"]) == set(b["properties"])
        assert a.get("required") == b.get("required")
        assert "tool_call_id" not in b["properties"]
    params = {s["function"]["name"]: s["function"]["parameters"]["properties"] for s in wire}
    assert "title" in params["show_widget"]
    assert params["grep"]["caseSensitive"]["default"] is True
    assert "nextWeekday" in params["date"]["action"]["enum"]
    assert params["date"]["weekday"]["maximum"] == 6
    assert params["present_files"]["items"]["items"]["required"] == ["target"]
    assert params["todo"]["updates"]["items"]["properties"]["status"]["enum"] == [
        "pending", "in_progress", "done"]
    assert params["subtasks"]["tasks"]["maxItems"] == 5
    assert params["askUserQuestion"]["options"]["minItems"] == 2
    assert params["exec"]["command"]["pattern"] == r"\S"


@pytest.mark.parametrize("text,needed", [
    ("读取 changelog.md 并导出到新文件", {"read", "glob", "write", "present_files"}),
    ("汇总两个文件，分别计算金额后交付", {"calculator", "read", "write", "present_files"}),
    ("把 todo 各项更新为完成", {"todo"}),
    ("Search the web for current rainfall", {"webSearch", "fetchWeb"}),
    ("打开网页并截图", {"browser", "exec"}),
    ("请帮我记住我的偏好", {"userMemory"}),
    ("有哪些技能？", {"list_skills"}),
    ("请并行检查几个子任务", {"subtasks"}),
    ("计算两地时区差异", {"date"}),
    ("需要我决定时先问我", {"askUserQuestion"}),
])
def test_related_tool_groups(text, needed):
    tools = coordinator_tools()
    assert needed <= selected_names(text, tools) < {t.name for t in tools}


def test_expansion_is_limited_to_current_run_and_registry(monkeypatch):
    monkeypatch.setattr(identity, "project", lambda: None)
    for tools in (coordinator_tools(), delegate.RESEARCH_TOOLS):
        model = Mock()
        model.bind_tools.side_effect = lambda schemas: {s["function"]["name"] for s in schemas}
        select, registry = routed_model(model, tools, "read notes.txt")
        available = {t.name for t in tools}
        assert {t.name for t in registry} == available | {"load_tools"}
        msgs = [HumanMessage(content="read notes.txt")]
        initial = select({"messages": msgs}, None)
        assert "load_tools" in initial and "exec" not in initial
        msgs.append(ToolMessage(name="load_tools", tool_call_id="1", content="loaded"))
        assert select({"messages": msgs}, None) == available
        assert "project_search" not in available
        msgs.append(HumanMessage(content="read again"))
        assert select({"messages": msgs}, None) == initial
        assert model.bind_tools.call_count == 2
    assert not {"write", "edit", "userMemory"} & available
    monkeypatch.setattr(identity, "project", lambda: {"id": "project"})
    assert "project_search" in selected_names("查询资料", coordinator_tools())


def test_model_only_compaction_keeps_ids_all_lines_citations_and_warnings():
    text = '20| "quoted"\n21| ' + "abc" * 5000 + "\n22| end"
    payloads = {
        "read": {"content": text, "path": "path", "size": 1024, "startLine": 20, "totalLines": 23,
                 "truncated": True, "notice": "分页"},
        "grep": {"matches": [{"file": "x", "line": i, "text": "data"} for i in range(100)],
                 "count": 100, "truncated": True},
        "show_widget": {"kind": "widget", "title": "chart", "html": "<div>chart</div>"},
        "project_search": {"hits": [{"url": "/ref", "location": "第 2 页", "text": "data"}]},
        "present_files": {"items": [{"target": "file", "archiveError": "failed"}]},
        "exec": {"rejected": True, "exitCode": None, "stderr": "rejected"},
        "todo": {"ok": True, "message": "changed", "remaining": 1, "todos": [{"status": "pending"}]},
    }
    msgs = [ToolMessage(name=name, tool_call_id=name, content=json.dumps(data, ensure_ascii=False))
            for name, data in payloads.items()]
    out = model_messages({"messages": msgs})
    assert all(a.tool_call_id == b.tool_call_id for a, b in zip(msgs, out))
    assert all(json.loads(m.content) == payloads[m.name] for m in msgs)
    assert all(len(b.content) <= len(a.content) for a, b in zip(msgs, out))
    result = {m.name: m.content for m in out}
    assert text in result["read"] and "分页" in result["read"]
    assert json.loads(result["grep"])["matches"][-1] == ["x", 99, "data"]
    assert "html" not in result["show_widget"]
    assert json.loads(result["todo"])["remaining"] == 1
    for name in ["project_search", "present_files", "exec"]:
        assert json.loads(result[name]) == payloads[name]


def test_errors_non_json_and_multimodal_unchanged():
    msgs = [AIMessage(content=""), ToolMessage(name="read", tool_call_id="1", content="{invalid"),
            ToolMessage(name="read", tool_call_id="2", status="error", content='{"content": "error"}'),
            ToolMessage(name="browser", tool_call_id="3", content=[{"type": "text", "text": "shot"}])]
    assert model_messages({"messages": msgs}) == msgs


def test_skill_uses_named_capabilities_without_loading_every_example():
    names = selected_names("/summarize @notes.md", coordinator_tools(),
                           "用户选择执行技能。网页用 fetchWeb，文件用 read。")
    assert {"fetchWeb", "read"} <= names
    assert not {"browser", "exec", "save_skill"} & names
    assert selected_names("继续", coordinator_tools()) == {t.name for t in coordinator_tools()}


def test_expansion_reaches_real_graph_and_compacts_only_the_model_copy(monkeypatch, tmp_path):
    import asyncio

    from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
    from langgraph.prebuilt import create_react_agent

    from cortex import config

    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    seen = []

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            seen.append({s["function"]["name"] for s in tools})
            return self

    def call(name, args):
        return AIMessage(content="", tool_calls=[{"name": name, "id": name, "args": args}])

    model = Model(responses=[call("load_tools", {}),
                             call("todo", {"action": "create", "steps": ["verify"]}),
                             AIMessage(content="done")])
    select, registry = routed_model(model, coordinator_tools(), "read notes.txt")
    graph = create_react_agent(select, registry, prompt=model_messages)
    result = asyncio.run(graph.ainvoke({"messages": [HumanMessage(content="read notes.txt")]}))
    assert len(seen) == 2 and "todo" not in seen[0] and "todo" in seen[1]
    assert "load_tools" in seen[0] and "load_tools" not in seen[1]
    assert result["messages"][-1].content == "done"
    assert "message" in json.loads(result["messages"][-2].content)
    assert "message" not in json.loads(model_messages(result)[-2].content)


def test_source_url_and_date_template_do_not_request_browser_or_writes():
    tools = coordinator_tools()
    names = selected_names("打开以下两份原文，核实创建日期（YYYY-MM-DD），只用这些页面。\n"
                           "https://example.org/tool.py\nhttps://example.org/edit.html", tools)
    assert "fetchWeb" in names
    assert not names & {"browser", "exec", "todo", "write", "edit", "date", "webSearch", "researchTask"}
    assert {"read", "fetchWeb"} <= selected_names("核查本地 a.txt 和原文 https://example.org/", tools)
    assert "webSearch" in selected_names("请联网搜索其他来源，核实 https://example.org/", tools)
    assert "browser" in selected_names("打开网页并截图 https://example.org/", tools)
    assert "write" in selected_names("调研本地 a.txt，写入 report.md", tools)


def test_explicit_sources_skip_discovery_but_unresolved_paths_can_expand():
    from cortex.agents.tool_context import research_note

    tools = coordinator_tools()
    prompt = "调研本地 rules.md、cost.csv，按条款核实价格。"
    names = selected_names(prompt, tools)
    assert "read" in names and not names & {"glob", "grep"}
    assert "首批直接 read" in research_note(prompt)
    for prefix in ("先查找", "遍历目录", "搜索", "匹配所有文件"):
        assert {"glob", "grep"} <= selected_names(prefix + prompt, tools)
    assert "首批直接 fetchWeb" in research_note("核实原文 https://example.org/test.pdf")
    assert "首批直接 read" not in research_note("核实原文 https://example.org/test.pdf")


def test_previous_evidence_budget_and_reformatting():
    from cortex.agents.coordinator import _useful_pages

    documents = {"rules.md": "杭州上限另行核定", "old.md": "其他城市沿用原规定"}
    answer = "依据 rules.md 和 old.md 的规则，建议按新标准执行"
    assert not _useful_pages(documents, "将结论整理成报告", answer)
    assert _useful_pages(documents, "核对原文再整理成报告", answer) == documents
    assert _useful_pages(documents, "按刚才规则，其他城市呢", answer) == documents
    assert _useful_pages(documents, "按刚才规则", answer + "杭州上限另行核定") == {"old.md": documents["old.md"]}
    assert not _useful_pages({**documents, "large.md": "资料" * 550}, "按刚才规则", answer)


def test_research_front_matter_keeps_sources_and_expands_on_second_request():
    url = "https://example.org/article"
    body = ("Article title\nAuthor :\nAuthor One\nAuthor Two\nCreated :\n2019-11-13\nStatus :\nFinal"
            "\nTable of Contents\nDetails\nAbstract\nSummary of the article.\n" + "source details " * 250)
    raw = {"url": url, "finalUrl": url, "ok": True, "content": body, "note": "truncated"}
    msg = ToolMessage(name="fetchWeb", tool_call_id="1", content=json.dumps(raw))
    state = {"messages": [msg, msg.model_copy(update={"tool_call_id": "2"})]}
    first, second = model_messages(state, request="核实原文的创建日期、作者和状态")
    info = json.loads(first.content)
    assert info["url"] == url and info["note"] == "truncated" and info["excerpt"]
    assert all(x in info["content"] for x in ["2019-11-13", "Author One", "Author Two", "Final"])
    assert len(first.content) < len(msg.content) / 2
    assert json.loads(second.content)["content"] == body
    assert json.loads(msg.content) == raw
    for query in ("核实原文作者及 Sponsor", "原文中作者给出的规则是什么", "请求全文"):
        assert json.loads(model_messages(state, request=query)[0].content)["content"] == body


def test_research_expansion_uses_only_visible_exact_same_source_prefix():
    def message(url, body):
        data = {"url":url, "ok":True, "content":body}
        return ToolMessage(name="fetchWeb", tool_call_id="id", content=json.dumps(data))

    prefix = "intro " * 150
    raw = [message("/a", prefix), message("/a", prefix+"extra"), message("/b", prefix+"other"),
           message("/a", "updated" + prefix)]
    result = [json.loads(m.content) for m in model_messages({"messages":raw}, request="调研原文")]
    assert result[1]["continuedAfterChars"] == len(prefix)
    assert result[0]["content"] + result[1]["content"] == prefix+"extra"
    assert result[2]["content"] == prefix+"other"
    assert result[3]["content"] == "updated"+prefix


def test_report_from_context_prefers_write_but_can_reload_sources():
    from cortex.agents.coordinator import _report_from_context

    pages = {"evidence.md":"details", "prices.csv":"x,5"}
    answer = "依据 evidence.md 和 prices.csv 得出结论"
    prompt = "请把结论整理成 summary.md"
    assert _report_from_context(pages, prompt, answer)
    assert not _report_from_context({}, prompt, answer)
    assert not _report_from_context(pages, prompt, "依据 evidence.md")
    assert not _report_from_context(pages, prompt+" 并交付附件", answer)
    assert not _report_from_context(pages, prompt+" 先复核原文", answer)
    assert not _report_from_context(pages, "把结论追加到 summary.md", answer)

    class Capture:
        def bind_tools(self, tools):
            return {s["function"]["name"] for s in tools}

    select, registry = routed_model(Capture(), coordinator_tools(), prompt,
                                    carry={"read","present_files"}, report_from_context=True)
    messages = [HumanMessage(content=prompt)]
    assert select({"messages":messages}, None) == {"write", "load_tools"}
    messages.append(ToolMessage(name="load_tools", tool_call_id="expand", content="files"))
    assert {"read","write","present_files"} <= select({"messages":messages}, None)
    assert "read" in {t.name for t in registry}
