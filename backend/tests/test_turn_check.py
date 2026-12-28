import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from cortex import config, identity, stores
from cortex.agents import context_compression, coordinator
from cortex.agents.tool_context import routed_model
from cortex.agents.turn_check import TurnCheck, recent_tools
from cortex.tools import coordinator_tools, delegate, exec_tool


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(config, "APPROVAL_TOOLS", {"exec"})
    monkeypatch.setattr(identity, "user_id", lambda: "tester")
    monkeypatch.setattr(identity, "project", lambda: None)
    monkeypatch.setattr(coordinator, "fire_auto_remember", lambda *_: None)


def test_search_recovers_multiple_terms_only_within_allowed_threads():
    stores.record_conversation("tester", "one", "南京巡检", "南京巡检第八批，登记人程静")
    stores.record_conversation("tester", "two", "南京巡检 登记人", "其他部门")
    stores.record_conversation("tester", None, "南京巡检 登记人", "unscoped")
    stores.record_conversation("other", "one", "南京巡检 登记人", "other")
    result = stores.search_conversation("tester", "南京巡检 登记人", threads=["one"])
    assert result["matchMode"] == "keywords"
    assert [r["text"] for r in result["hits"]] == ["南京巡检第八批，登记人程静"]
    result = stores.search_conversation("tester", "南京巡检 登记人", threads=["one", "two"])
    assert "matchMode" not in result and result["hits"][0]["threadId"] == "two"
    assert not stores.search_conversation("tester", "南京巡检 无关词", threads=["one"])["hits"]


def test_query_specific_recall_does_not_contaminate_cached_summary(monkeypatch):
    from langchain_core.messages import SystemMessage

    monkeypatch.setattr(config, "KEEP_MESSAGES", 2)
    monkeypatch.setattr(config, "COMPACT_AT", 1)
    summarize = AsyncMock(return_value="summary")
    monkeypatch.setattr(context_compression, "run_summarizer", summarize)
    msgs = [SystemMessage(content="policy")]
    for body in ["山谷小组由李林负责", "浅湾小组由齐乐负责", "山谷变更为许林负责"]:
        msgs += [HumanMessage(content=body), AIMessage(content="好的")]

    def ask(question):
        return asyncio.run(context_compression.compact_messages(
            [*msgs, HumanMessage(content=question)], "specific"))

    valley = ask("请查山谷")
    assert isinstance(valley[1], HumanMessage)
    assert valley[1].content.index("李林") < valley[1].content.index("许林")
    assert "李林" not in valley[0].content
    bay = ask("请查浅湾")
    assert "齐乐" in bay[1].content and "许林" not in bay[1].content
    summarize.assert_awaited_once()


def test_recent_tools_do_not_leak_across_threads_or_survive_topic_switch():
    for tool in ["browser", "todo", "read"]:
        stores.record_conversation("tester", "one", "question", "answer", used_tools=[tool, "exec"])
    assert recent_tools("tester", "one", "接着做") == {"read", "todo"}
    assert not recent_tools("tester", "two", "接着做")
    assert not recent_tools("other", "one", "接着做")
    assert not recent_tools("tester", "one", "换个话题")
    stores.record_conversation("tester", "one", "换个话题", "answer", used_tools=["calculator"])
    assert recent_tools("tester", "one", "接着做") == {"calculator"}


def test_group_expansion_accumulates_without_exceeding_worker_permissions():
    class Capture:
        def bind_tools(self, tools):
            return {s["function"]["name"] for s in tools}

    for tools in [coordinator_tools(), delegate.RESEARCH_TOOLS]:
        select, _ = routed_model(Capture(), tools, "calculate 3 + 4", carry={"todo"})
        state = {"messages": [HumanMessage(content="calculate")]}
        names = select(state, None)
        assert "fetchWeb" not in names and "read" not in names
        for group in ["files", "web"]:
            state["messages"].append(ToolMessage(name="load_tools", tool_call_id=group, content=group))
            names = select(state, None)
            assert "read" in names
            assert ("fetchWeb" in names) == (group == "web")
            assert names <= {t.name for t in tools} | {"load_tools"}
        if tools is delegate.RESEARCH_TOOLS:
            assert not names & {"write", "edit", "todo"}


def test_fresh_source_check_requires_distinct_paths_before_write():
    check = TurnCheck("重新读取两份文件，合并更新结果", set(), False)
    for _ in range(2):
        check.observe("read", {"path": "a", "content": "first"}, False)
    check.observe("write", {"path": "out"}, False)
    assert check.unsupported("已经更新")
    check.observe("read", {"path": "b", "content": "second"}, False)
    assert check.unsupported("已经更新")
    check.observe("write", {"path": "out"}, False)
    assert not check.pending


@pytest.mark.parametrize("text", ["如何修改这个文件？", "不要修改文件，只说明操作", "Explain how to write a file"])
def test_advisory_requests_do_not_trigger_operation_checks(text):
    assert not TurnCheck(text, {"write"}, False).pending


def invoke(monkeypatch, responses, text, *, metadata=None):
    class Scripted(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            return self

    model = Scripted(responses=responses)
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)

    async def drive():
        events = []
        async for chunk in coordinator.run("guard", "run", {"messages": [{"role": "user", "content": text}]}):
            if chunk.startswith("data: "):
                events.append(json.loads(chunk[6:]))
        return events

    events = asyncio.run(asyncio.wait_for(drive(), 5))
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    reply = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    assert reply == stores.thread_turns("tester", "guard")[-1]["text"]
    if metadata is not None:
        metadata.update(events[-1]["metadata"])
    return reply, events[-1]["metadata"]["operationRetry"]


def call(name, **args):
    return AIMessage(content="", tool_calls=[{"id": "id", "name": name, "args": args}])


def test_unverified_reply_never_streams_and_is_repaired_once(monkeypatch):
    result, retry = invoke(monkeypatch, [
        AIMessage(content="已更新（未经验证）"),
        call("todo", action="create", steps=["one", "two"]), AIMessage(content="创建成功")
    ], "创建待办清单")
    assert retry and result == "创建成功"
    assert len(stores.read_todos("tester")) == 2
    assert recent_tools("tester", "guard", "继续") == {"todo"}


def test_two_unsupported_answers_finish_honestly(monkeypatch):
    reply, retry = invoke(monkeypatch, [AIMessage(content="已写入"), AIMessage(content="已更新")],
                          "写入 report.txt")
    assert retry and "未能核实" in reply and "已写入" not in reply


def test_an_actual_error_never_reissues_the_write(monkeypatch):
    reply, retry = invoke(monkeypatch, [
        call("write", path="../outside", content="text"), AIMessage(content="已写入")
    ], "写入文件")
    assert not retry and "未能核实" in reply


def test_rejected_command_never_prompts_a_new_attempt(monkeypatch):
    deny = AsyncMock(return_value=False)
    monkeypatch.setattr(exec_tool.approval, "wait_decision", deny)
    reply, retry = invoke(monkeypatch, [
        call("exec", command="touch example.txt"), AIMessage(content="已创建")
    ], "创建 example.txt")
    assert not retry and "未能核实" in reply
    deny.assert_awaited_once()


@pytest.mark.parametrize("order", ["创建先后", "创建时间", "更新日期", "修改记录"])
def test_followup_about_publication_date_is_not_a_file_mutation(order):
    check = TurnCheck(f"再打开下一条原文，按{order}排序", {"read", "fetchWeb"}, False)
    assert set(check.pending) == {"fetchWeb"}
    check.observe("fetchWeb", {"ok": True, "content": "source"}, False)
    assert not check.pending


def test_grouped_sum_rejects_omitted_values_then_accepts_correction(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    (root / 'one.csv').write_text('team,amount\nA,0.1\nA,0.2\n')
    (root / 'two.csv').write_text('team,amount\nA,1\nB,2\n')
    result, retry = invoke(monkeypatch, [
        call('read', path='one.csv'), call('read', path='two.csv'),
        call('write', path='total.csv', content='team,amount\nA,1.2\nB,2'),
        call('write', path='total.csv', content='team,amount\nA,1.3\nB,2'),
        AIMessage(content="已保存")], "合并 one.csv 和 two.csv，按 team 汇总 amount，写入 total.csv")
    assert result == "已保存" and not retry
    assert (root / 'total.csv').read_text().endswith('A,1.3\nB,2')


def test_intercept_bad_sum_without_creating_file(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    (root / 'one.csv').write_text('team,amount\nA,1\nA,2\n')
    result, _ = invoke(monkeypatch, [
        call('read', path='one.csv'),
        call('write', path='total.csv', content='team,amount\nA,1'),
        AIMessage(content="已保存")], "读取 one.csv，按 team 汇总 amount，写入 total.csv")
    assert not (root / 'total.csv').exists()
    assert '未能核实' in result


def test_loop_collects_answer_without_tools(monkeypatch):
    md = {}
    reply, _ = invoke(monkeypatch, [
        *[call('calculator', expression='2+3') for _ in range(3)],
        AIMessage(content="5")], "加起来是多少？", metadata=md)
    assert md["toolLoopStopped"]
    assert reply == "5"


def test_bare_math_answer_repaired_before_becoming_visible(monkeypatch):
    reply, _ = invoke(monkeypatch, [AIMessage(content="14")], "计算 11 + 3 + 5，只输出数字")
    assert reply == "19"


def test_group_sum_handles_external_changes_and_blocks_bad_edit():
    from cortex.agents.calculation import GroupSum
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    source = root / "items.csv"
    source.write_text("store,sales\na,2\na,5\n")
    (root / 'summary.csv').write_text("store,sales\na,5\n")
    totals = GroupSum.parse("按同样规则重新计算并更新文件", "读取 items.csv，按 store 合计 sales，写入 summary.csv")
    tools = {t.name: t for t in totals.bind(coordinator_tools())}

    async def exercise():
        result = await tools['read'].ainvoke({"path": "items.csv"})
        assert result['groupSum'] == {'a': '7'}
        source.write_text("store,sales\na,2\na,5\na,10\n")
        args = {'path': 'summary.csv', 'old_string': 'a,5', 'new_string': 'a,7'}
        with pytest.raises(ValueError, match="源表已变化"):
            await tools['edit'].ainvoke(args)
        await tools['read'].ainvoke({"path": "items.csv"})
        with pytest.raises(ValueError, match="分组求和不符"):
            await tools['edit'].ainvoke(args)
        assert (root / "summary.csv").read_text().endswith('a,5\n')
        await tools['edit'].ainvoke({**args, 'new_string': 'a,17'})
        assert (root / "summary.csv").read_text().endswith('a,17\n')
        assert totals.checked == 2 and totals.blocked == 1

    asyncio.run(exercise())


def test_calculation_scope_and_decimal_precision():
    from cortex.agents.calculation import GroupSum, exact_answer
    assert exact_answer("计算 3 - 0.7 × 2").verify("1") == "1.6"
    assert exact_answer("计算 3-1").verify("不是 3，是 2") == "不是 3，是 2"
    assert exact_answer("计算 2/3，取整") is None
    assert exact_answer("计算 2025-01-01 到今天相差几天") is None
    assert not GroupSum.parse("读取 original.csv，按 brand 合计 price，排除退款，写入 output.csv")
    assert not GroupSum.parse("读取 original.csv，按 brand 合计 price，写入 original.csv")


def test_repeated_sequence_detected_but_new_page_and_changed_content_are_progress():
    from cortex.agents.tool_loop import repeating
    cycle = []
    for i in range(3):
        for name, args, data in [('write', {'path': 'a', 'content': 'x'}, str(i)),
                                 ('read', {'path': 'a', 'offset': 1}, 'same'),
                                 ('edit', {'path': 'a'}, 'bad')]:
            cycle.extend([call(name, **args), ToolMessage(
                name=name, tool_call_id='id', content=data, status='error' if name=='edit' else 'success')])
    assert repeating(cycle)
    assert not repeating(cycle[:12])
    assert not repeating([*cycle, HumanMessage(content="再查一次")])
    cycle[-3].content = 'new'
    assert not repeating(cycle)
    cycle[-3].content = 'same'
    cycle[-4].tool_calls[0]['args']['offset'] = 2
    assert not repeating(cycle)


def test_search_dedup_retains_new_evidence_and_raw_data():
    from cortex.agents.tool_results import model_messages
    source = {"url": "/d", "path": "d", "location": "片段1", "text": "原文" * 100}
    other = dict(source, location="片段2")
    messages = [ToolMessage(name='project_search', tool_call_id=str(i),
                            content=json.dumps({'hits': hits}))
                for i, hits in enumerate([[source], [dict(source, score=0.9), other]])]
    compact = model_messages({'messages': messages})
    assert json.loads(compact[0].content)['hits'] == [source]
    assert json.loads(compact[1].content)['hits'] == [other, {'duplicatesInContext': 1}]
    assert json.loads(messages[1].content)['hits'][0]['text'] == source['text']


def test_plan_is_released_on_first_tool_delta_without_leaking_claim(monkeypatch):
    from langchain_core.messages import AIMessageChunk
    released = asyncio.Event()

    class Graph:
        async def astream_events(self, *args, **kwargs):
            meta = {"langgraph_node": "agent"}
            for chunk in (AIMessageChunk(content="我先核对目录。"),
                          AIMessageChunk(content="", tool_call_chunks=[dict(name="write", args="", id="id", index=0)])):
                yield dict(event="on_chat_model_stream", metadata=meta, data={"chunk":chunk})
            await asyncio.wait_for(released.wait(), 1)
            msg = call("write", path="result.txt", content="verified")
            msg.content = "我先核对目录。"
            yield dict(event="on_chat_model_end", metadata=meta, data={"output":msg})
            yield dict(event="on_chain_end", name="tools", parent_ids=["root"], metadata={"langgraph_node":"tools"},
                       data={"output":[ToolMessage(name="write", tool_call_id="id", content='{"path":"result.txt"}')]})
            yield dict(event="on_chat_model_end", metadata=meta, data={"output":AIMessage(content="已写入")})

    monkeypatch.setattr(coordinator, "create_react_agent", lambda *a, **k: Graph())
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: None)

    async def exercise():
        out = []
        async for event in coordinator.run("plan", "run", {"messages": [{"role":"user","content":"写入 result.txt"}]}):
            data = json.loads(event[6:])
            if data["type"] == "TEXT_MESSAGE_CONTENT":
                out.append(data["delta"])
                released.set()
        assert out == ["我先核对目录。", "已写入"]
        assert stores.thread_turns("tester", "plan")[-1]["text"] == "已写入"

    asyncio.run(exercise())
    assert not TurnCheck("写入文件", set(), False).safe_plan("我先核对，已写入。")
    assert not TurnCheck("写入文件，只给结果", set(), False).safe_plan("我先核对目录。")


def test_page_dedup_keeps_citations_and_distinguishes_updated_page():
    from cortex.agents.tool_results import model_messages
    def page(i, text):
        return ToolMessage(name="fetchWeb", tool_call_id=str(i), content=json.dumps({
            "url": "https://example.org/doc", "ok": True, "content": text}))

    old = "old " * 200
    current = "current " * 200
    raw = [page(1, old), page(2, old), page(3, current)]
    output = model_messages({"messages": raw})
    assert old in output[0].content and current in output[2].content
    assert old not in output[1].content and old in raw[1].content
    assert all("https://example.org/doc" in x.content for x in output)
    assert [x.tool_call_id for x in output] == ["1", "2", "3"]


def test_parallel_mixed_tool_batch_keeps_legitimate_work():
    from cortex.agents.tool_loop import repeating
    messages = []
    for i in range(3):
        messages += [
            AIMessage(content="", tool_calls=[
                {"id": "a", "name": "read", "args": {"path": "common"}},
                {"id": "b", "name": "read", "args": {"path": str(i)}}]),
            ToolMessage(name="read", tool_call_id="a", content="same"),
            ToolMessage(name="read", tool_call_id="b", content="same"),
        ]
    assert not repeating(messages)


def test_missing_final_amount_is_retried_without_streaming_the_wrong_value(monkeypatch):
    request = "计算金额，仅返回 JSON，全部四舍五入到分。"
    md = {}
    reply, retry = invoke(monkeypatch, [
        call("calculator", expression="0.67*3"),
        AIMessage(content='{"net":2.01,"gross":3.01}'),
        call("calculator", expression="2.01*1.5"),
        AIMessage(content='{"net":2.01,"gross":3.02}')], request, metadata=md)
    assert retry and md["roundingRetry"] == 1
    assert json.loads(reply) == {"net":2.01, "gross":3.02}


def test_final_format_only_releases_a_verified_read_count(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir(parents=True, exist_ok=True)
    (root / "record.txt").write_text("K-022")
    md = {}
    answer, retry = invoke(monkeypatch, [
        call("read", path="record.txt"), call("read", path="record.txt"),
        AIMessage(content="已核对。\n**结果：K-022 | 3**")],
        "读取 record.txt 两次，先说明结果，最后给出编号，格式为 编号|次数。", metadata=md)
    assert answer == "已核对。\nK-022|2"
    assert md["formatNormalized"] and not retry


def test_json_only_preserves_lexical_precision_and_strips_fences(monkeypatch):
    exact = '{"price":123456789123456789.035}'
    reply, retry = invoke(monkeypatch, [AIMessage(content="```json\n" + exact + "\n```")], "请仅返回 JSON。")
    assert reply == exact and not retry


def test_json_format_retry_rejects_duplicate_keys_without_repeating_actions(monkeypatch):
    md = {}
    reply, retry = invoke(monkeypatch, [
        AIMessage(content='{"a":1,"a":2}'), AIMessage(content='{"a":1}')],
        "请仅返回 JSON。", metadata=md)
    assert reply == '{"a":1}' and retry and md["formatRetry"]


def test_invalid_json_after_side_effect_cannot_trigger_a_second_action(monkeypatch):
    reply, retry = invoke(monkeypatch, [
        call("write", path="memo.txt", content="hi"), AIMessage(content="已写入")],
        "写入 memo.txt，仅返回 JSON。")
    assert "error" in json.loads(reply) and not retry


def test_read_only_research_does_not_require_a_write():
    check = TurnCheck("调研本地材料，核查 item.md，不得修改源文件。", set(), False)
    assert "write" not in check.pending
    assert "write" in TurnCheck("不得修改原始资料，写入 report.txt。", set(), False).pending


def test_count_contract_suppresses_unsolicited_prose_but_preserves_failures(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir(parents=True, exist_ok=True)
    (root / "task.txt").write_text("FOUND")
    request = "读取 task.txt，按实际读取次数回答，格式为 状态|次数。"
    for prefix, expected in [("读取结果如下。", "FOUND|1"), ("部分读取失败", "部分读取失败\nFOUND|1")]:
        reply, retry = invoke(monkeypatch, [
            call("read", path="task.txt"), AIMessage(content=prefix + "\n**结果：FOUND|1**")], request)
        assert reply == expected and not retry


def test_duplicate_write_after_reread_sets_stop_reason(monkeypatch):
    md = {}
    answer, retry = invoke(monkeypatch, [
        call("write", path="result.txt", content="report"),
        call("read", path="result.txt"),
        call("write", path="result.txt", content="report"),
        AIMessage(content="已保存")], "写入 result.txt，内容 report", metadata=md)
    assert answer == "已保存" and not retry
    assert md["toolStopReason"] == "duplicate_write" and md["toolLoopStopped"]


@pytest.mark.parametrize("request_text", [
    "把这份最终成果以可下载的形式发给我，不要只给路径，别再动数据。",
    "只读检查 report.csv，禁止写入文件。",
    "请把 report.csv 作为附件发给我。",
    "Send me the file without modifying it.",
    "只读取 data.csv，不要改动任何文件。",
])
def test_read_only_scope_survives_carry_and_expansion(request_text):
    from cortex.agents.turn_check import scoped_tools

    class Capture:
        def bind_tools(self, tools):
            return {s["function"]["name"] for s in tools}

    blocked = {"write", "edit", "exec", "browser", "todo", "subtasks", "save_skill",
               "userMemory", "planTask", "researchTask"}
    check = TurnCheck(request_text, blocked, False)
    assert check.read_only
    allowed = scoped_tools(coordinator_tools(), check.read_only)
    select, registry = routed_model(Capture(), allowed, request_text, carry=blocked)
    assert not blocked.intersection(t.name for t in registry)
    for group in ("files", "all"):
        result = ToolMessage(name="load_tools", tool_call_id=group, content=group)
        names = select({"messages": [HumanMessage(content=request_text), result]}, None)
        assert {"read", "present_files"} <= names
        assert names.isdisjoint(blocked)


@pytest.mark.parametrize("text", [
    "不要修改原文件，另存为 new.csv 后发给我。",
    "把表合并写入 total.csv，用文件卡片交付。",
    "请生成报告并交付",
    "Create report.txt and send me the file.",
])
def test_write_then_deliver_allows_requested_work(text):
    assert not TurnCheck(text, set(), False).read_only


def test_delivery_rejects_unadvertised_write_even_after_expansion(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    target = root / "report.csv"
    target.write_text("original")
    metadata = {}
    invoke(monkeypatch, [
        call("load_tools", group="all"),
        call("write", path="report.csv", content="forbidden"),
        call("present_files", items=[{"target": "report.csv"}]),
        AIMessage(content="已交付")], "请提供下载 report.csv，别再动数据。", metadata=metadata)
    assert metadata["readOnlyTurn"]
    assert target.read_text() == "original"


def test_group_sum_corrects_wrong_totals_on_first_full_write(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    (root / "items.csv").write_text("key,amount\nB,8.100\nB,-2.01\nA,1\n")
    metadata = {}
    invoke(monkeypatch, [
        call("read", path="items.csv"),
        call("write", path="out.csv", content="key,amount\r\nA,1.00\r\nB,9\r\n"),
        AIMessage(content="已写入")], "读取 items.csv，按 key 汇总 amount，写入 out.csv，表头 key,amount",
        metadata=metadata)
    assert (root / "out.csv").read_bytes() == b"key,amount\r\nA,1.00\r\nB,6.090\r\n"
    assert metadata["calculationChecks"] == metadata["calculationCorrections"] == 1
    assert not metadata["operationRetry"]


def test_group_sum_never_guesses_missing_rows_or_overwrites_changed_sources():
    from cortex.agents.calculation import GroupSum
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    source = root / "items.csv"
    source.write_text("key,amount\nB,8\nA,1\n")
    calc = GroupSum.parse("按同样规则更新文件", "读取 items.csv，按 key 汇总 amount，写入 out.csv，表头 key,amount")
    tools = {t.name:t for t in calc.bind(coordinator_tools())}

    async def exercise():
        await tools["read"].ainvoke({"path":"items.csv"})
        for body in ("A,9", "A,1\nA,2\nB,2", "A,1\nB,1\nC,1", "A,bad\nB,1"):
            with pytest.raises(ValueError, match="分组求和不符"):
                await tools["write"].ainvoke({"path":"out.csv","content":"key,amount\n"+body})
        source.write_text("key,amount\nB,3\nA,2\n")
        with pytest.raises(ValueError, match="源表已变化"):
            await tools["write"].ainvoke({"path":"out.csv","content":"key,amount\nA,1\nB,2"})
        assert not (root/"out.csv").exists()
        assert calc.corrected == 0

    asyncio.run(exercise())


def test_previous_output_checks_last_turn_current_bytes_and_delivery_scope():
    from cortex import files
    from cortex.tools.reuse import previous_output
    record = files.write_text_file("tester", "config.txt", "port=1211")
    stores.record_conversation("tester", "cfg", "生成配置", "ok",
                               deliveries=[dict(name="write",content=json.dumps(record))], used_tools=["write"])
    outputs = {}
    assert recent_tools("tester","other","复制 config.txt",outputs) == set()
    assert outputs == {}
    assert "write" in recent_tools("tester","cfg","复制 config.txt",outputs)
    assert previous_output("tester",outputs,"修改 config.txt") == {"config.txt":"1| port=1211"}
    assert not previous_output("tester",outputs,"重新读取 config.txt")
    assert not previous_output("tester",outputs,"修改 other-config.txt")
    assert not previous_output("tester",outputs,"刚才的文件")
    assert "port" not in previous_output("tester",outputs,"交付刚才的成果",delivery=True)["config.txt"]
    (config.WORKSPACE_BASE/"tester"/"config.txt").write_text("port=2222")
    assert not previous_output("tester",outputs,"修改 config.txt")
    stores.record_conversation("tester","cfg","other","done")
    later = {}
    recent_tools("tester","cfg","修改 config.txt",later)
    assert not later


def test_exact_numeric_edit_emits_only_the_committed_result(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "ws")
    path = config.WORKSPACE_BASE / "tester" / "live.ini"
    path.parent.mkdir(parents=True)
    path.write_text("count=4\n")
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "artifacts.db")
    md = {}
    reply, _ = invoke(monkeypatch, [
        call("read", path="live.ini"),
        call("edit", path="live.ini", old_string="count=4", new_string="count=9"),
        AIMessage(content="Unexpected call"),
    ], "把 live.ini 的次数改为 9，其余不变，以磁盘现状为准。", metadata=md)
    assert md["editComplete"] and "count=9" in reply and "Unexpected" not in reply
    assert path.read_text() == "count=9\n"
