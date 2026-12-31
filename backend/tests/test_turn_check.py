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

    for tools in [coordinator_tools(), delegate.WORKER_BASE_TOOLS]:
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
        if tools is delegate.WORKER_BASE_TOOLS:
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


def invoke(monkeypatch, responses, text, *, metadata=None, results=None, updates=None, **run_options):
    class Scripted(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            return self

    model = Scripted(responses=responses)
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)

    async def drive():
        events = []
        async for chunk in coordinator.run("guard", "run", {**run_options, "messages": [{"role": "user", "content": text}]}):
            if chunk.startswith("data: "):
                events.append(json.loads(chunk[6:]))
        return events

    events = asyncio.run(asyncio.wait_for(drive(), 5))
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    reply = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    assert reply == stores.thread_turns("tester", "guard")[-1]["text"]
    if updates is not None:
        updates.extend(e for e in events if e["type"] == "TODO_UPDATE")
    if results is not None:
        results.extend(e["content"] for e in events if e["type"] == "TOOL_CALL_RESULT")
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
    assert "fetchWeb" in check.carry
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


@pytest.mark.parametrize("base", ["https://www.so.com/link?m=", "https://example.org/news/"])
@pytest.mark.parametrize("retry_ok", [True, False])
def test_unfinished_search_link_retries_without_publishing_broken_text(monkeypatch, retry_ok, base):
    from langchain_core.messages import AIMessageChunk

    url = base + "abc123" * 40
    broken = "建议先试用。\n\n据[IT之家报道](" + url * 10
    complete = "建议先试用。之后按使用频率决定。"
    calls = []

    class Graph:
        async def astream_events(self, inputs, **kwargs):
            calls.append(inputs["messages"])
            meta = {"langgraph_node": "agent"}
            if len(calls) == 1:
                yield dict(event="on_chat_model_end", metadata=meta,
                           data={"output": call("webSearch", query="开发")})
                result = ToolMessage(name="webSearch", tool_call_id="id", content=json.dumps([{"url": url}]))
                yield dict(event="on_chain_end", name="tools", parent_ids=["root"],
                           metadata={"langgraph_node": "tools"}, data={"output": [result]})
            text = complete if retry_ok and len(calls) > 1 else broken
            for part in (text[:4], text[4:]):
                yield dict(event="on_chat_model_stream", metadata=meta,
                           data={"chunk": AIMessageChunk(content=part)})
            yield dict(event="on_chat_model_end", metadata=meta, data={"output": AIMessage(content=text)})

    monkeypatch.setattr(coordinator, "create_react_agent", lambda *a, **k: Graph())
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: None)

    async def exercise():
        payload = {"messages": [{"role": "user", "content": "做ios开发"}]}
        events = [json.loads(e[6:]) async for e in coordinator.run("links", "run", payload)]
        text = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
        assert url not in text and len(calls) == 2
        assert any(isinstance(m, ToolMessage) for m in calls[1])
        if retry_ok:
            assert text == stores.thread_turns("tester", "links")[-1]["text"]
            assert text == complete
        else:
            assert "未完整生成" in text
            assert events[-1]["type"] == "RUN_ERROR"

    asyncio.run(exercise())


def test_real_graph_continues_after_tool_without_replaying_it(monkeypatch):
    reply, _ = invoke(monkeypatch, [
        call("todo", action="create", steps=["one", "two"]),
        AIMessage(content="已创建。第一项。", response_metadata={"finish_reason": "length"}),
        AIMessage(content="第一项。第二项。", response_metadata={"finish_reason": "stop"}),
    ], "创建待办清单")
    assert reply == "已创建。第一项。第二项。"
    assert len(stores.read_todos("tester")) == 2


def test_direct_web_fetch_returns_model_answer_without_research(monkeypatch):
    from cortex.tools import fetch as web

    url = "https://agency.example.org/bulletin"
    fetch = AsyncMock(return_value={"url": url, "ok": True, "content": "Rainfall was 419 mm."})
    monkeypatch.setattr(web, "_fetch_page", fetch)
    md, results = {}, []
    answer = f"降水量为 419 mm。[原文]({url})"
    reply, retry = invoke(monkeypatch, [call("fetchWeb", url=url), AIMessage(content=answer)],
                          f"打开原文 {url} 看降水量", metadata=md, results=results)
    assert reply == answer and not retry and "research" not in md
    assert len(results) == 1 and "419 mm" in results[0]
    fetch.assert_awaited_once()


def test_no_search_delegates_in_any_registry():
    for tools in (coordinator_tools(), delegate.WORKER_BASE_TOOLS, delegate.WORKER_TOOLS):
        names = {tool.name for tool in tools}
        assert {"fetchWeb", "exec"} <= names
        assert not {"domain_search", "researchTask", "readPage", "findInPage"} & names


def test_named_outputs_and_deliveries_require_individual_current_receipts():
    check = TurnCheck("读取 source.csv，创建 a.txt 和 b.txt，用文件卡片交付 a.txt 和 b.txt", set(), False)
    check.observe("write", {"path": "elsewhere/a.txt"}, False)
    check.observe("write", {"path": "b.txt", "artifactId": "b"}, False)
    check.observe("present_files", {"items": [{"kind": "file", "target": "b.txt", "artifactId": "b"}]}, False)
    assert check.unsupported("全部完成") and "a.txt" in check.note()
    check.observe("write", {"path": "a.txt", "artifactId": "a"}, False)
    assert "write" not in check.pending and "present_files" in check.pending
    check.observe("present_files", {"items": [{"kind": "file", "target": "a.txt", "artifactId": "a"}]}, False)
    assert not check.pending
    check.observe("edit", {"path": "a.txt"}, False)
    assert check.unsupported("已交付")


def test_missing_file_card_is_recovered_without_repeating_write(monkeypatch):
    metadata = {}
    reply, retried = invoke(monkeypatch, [
        call("write", path="out.txt", content="ok"), AIMessage(content="已完成（未交付）")
    ], "创建 out.txt，用文件卡片交付 out.txt", metadata=metadata)
    assert not retried
    assert "未交付" not in reply and "out.txt" in reply
    events = stores.thread_turns("tester", "guard")[-1]["deliveries"]
    assert [e["name"] for e in events] == ["write", "present_files"]
    assert json.loads(events[-1]["content"])["items"][0]["artifactId"]
    assert metadata["recoveredDeliveries"] == ["out.txt"]


def test_invalid_json_never_commits_and_model_can_fix_it(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    (root / "data.json").write_text('{"old":true}')
    reply, _ = invoke(monkeypatch, [
        call("write", path="data.json", content='{"a":1,"a":2}'),
        AIMessage(content="已写入")
    ], "写入 data.json，确保是合法 JSON")
    assert (root / "data.json").read_text() == '{"old":true}'
    assert "未能核实" in reply
    reply, _ = invoke(monkeypatch, [
        call("write", path="data.json", content='{bad'),
        call("write", path="data.json", content='```json\n{"price":1.20}\n```'),
        AIMessage(content="已写入")
    ], "写入 data.json，确保是合法 JSON")
    assert (root / "data.json").read_text() == '{"price":1.20}'
    assert reply == "已写入"


def test_requested_commands_each_need_a_clean_exit_and_no_later_change():
    check = TurnCheck("修改 app.py，然后运行 `pytest -q` 和 `npm run build`", set(), False)
    check.observe("write", {"path": "app.py"}, False)
    check.observe("exec", {"command": "echo pytest -q", "exitCode": 0}, False)
    assert check.unsupported("测试通过") and "pytest -q" in check.note()
    check.observe("exec", {"command": "pytest -q", "exitCode": 0}, False)
    assert check.unsupported("构建成功") and "npm run build" in check.note()
    check.observe("exec", {"command": "npm run build", "exitCode": 0}, False)
    assert not check.pending
    check.observe("edit", {"path": "app.py"}, False)
    assert check.unsupported("全部通过")


def test_failed_exec_without_payload_cannot_be_reported_as_passed():
    check = TurnCheck("运行测试", set(), False)
    check.observe("exec", {}, True)
    assert check.unsupported("测试通过")


@pytest.mark.parametrize("prompt", [
    "创建 a.txt和b.txt",
    "创建 a.txt，并创建 b.txt",
    "创建 a.txt、b.txt，同时创建待办清单",
])
def test_one_file_cannot_cover_other_outputs(prompt):
    check = TurnCheck(prompt, set(), False)
    check.observe("todo", {"action": "create", "ok": True}, False)
    check.observe("write", {"path": "a.txt"}, False)
    assert check.unsupported("全部完成") and "b.txt" in check.note()
    check.observe("write", {"path": "b.txt"}, False)
    assert not check.pending


def test_version_mismatch_does_not_publish_another_card():
    check = TurnCheck("创建 report.md，用文件卡片交付 report.md", set(), False)
    check.observe("write", {"path": "report.md", "artifactId": 10}, False)
    check.observe("present_files", {"items": [
        {"kind": "file", "target": "report.md", "artifactId": 11}]}, False)
    assert check.unsupported("已交付") and not check.missing_cards()


def test_failed_json_edit_cannot_damage_existing_data(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    (root / "data.json").write_text('{"ok":true}')
    reply, _ = invoke(monkeypatch, [
        call("edit", path="data.json", old_string="true", new_string="NaN"), AIMessage(content="已修改")
    ], "修改 data.json")
    assert (root / "data.json").read_text() == '{"ok":true}'
    assert "未能核实" in reply


def test_coordinator_does_not_publish_false_partial_success(monkeypatch):
    reply, retried = invoke(monkeypatch, [
        call("write", path="one.txt", content="one"), AIMessage(content="全部完成")
    ], "创建 one.txt 和 two.txt")
    assert not retried and "two.txt" in reply and "全部完成" not in reply


def test_same_file_delivery_cannot_replace_another():
    check = TurnCheck("用文件卡片交付 a.txt、b.txt", set(), False)
    for _ in range(2):
        check.observe("present_files", {"items": [
            {"kind": "file", "target": "a.txt", "artifactId": 1}]}, False)
    assert check.unsupported("已交付") and "b.txt" in check.note()


def test_local_capabilities_are_not_rejected_for_missing_web_evidence(monkeypatch):
    reply, _ = invoke(monkeypatch, [
        call("list_skills"), AIMessage(content="可用斜杠指令包括 /summarize")
    ], "我当前可以使用的斜杠指令有哪些？")
    assert "/summarize" in reply


def test_local_assignment_question_uses_thread_evidence(monkeypatch):
    reply, _ = invoke(monkeypatch, [
        AIMessage(content="交接人是小赵")
    ], "本次交接人是谁？")
    assert reply == "交接人是小赵"


def test_explicit_project_sources_are_not_sent_to_public_review(monkeypatch):
    from cortex.tools import search_pro
    mock = AsyncMock()
    monkeypatch.setattr(search_pro, "_search", mock)
    reply, _ = invoke(monkeypatch, [AIMessage(content="没有找到对应条款")],
                      "根据项目知识库核实当前报销上限是多少？")
    assert reply == "没有找到对应条款"
    mock.assert_not_called()


def test_browser_requires_observation_after_interaction():
    check = TurnCheck("在浏览器点击保存按钮并验证页面结果", set(), False)
    check.observe("browser", {"action": "snapshot", "result": {"found": True, "text": "保存"}}, False)
    check.observe("browser", {"action": "click", "result": {"found": False}}, False)
    assert check.unsupported("保存成功") and check.attempted
    check.observe("browser", {"action": "click", "result": {"found": True}}, False)
    assert check.unsupported("已验证")
    check.observe("browser", {"action": "snapshot", "result": {"found": False}}, False)
    assert check.unsupported("验证通过")
    check.observe("browser", {"action": "snapshot", "result": {"found": True, "text": "保存成功"}}, False)
    assert not check.pending


def test_browser_error_cannot_be_replayed_as_success():
    check = TurnCheck("点击提交", set(), False)
    check.observe("browser", {"error": "page closed"}, False)
    assert check.attempted and check.unsupported("已提交")


@pytest.mark.parametrize("extension", ["xlsx", "pptx", "docx"])
def test_corrupt_office_file_does_not_pass_delivery(monkeypatch, tmp_path, extension):
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    path = f"report.{extension}"
    (root / path).write_bytes(b"PK\x03\x04broken")
    reply, retried = invoke(monkeypatch, [
        call("present_files", items=[{"target": path}]), AIMessage(content="已交付")
    ], f"用文件卡片交付 {path}")
    assert not retried and "未能核实" in reply
    assert not stores.thread_turns("tester", "guard")[-1].get("deliveries")


def test_valid_office_file_is_delivered(monkeypatch, tmp_path):
    from docx import Document
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    doc = Document()
    doc.add_paragraph("报告")
    doc.save(root / "report.docx")
    reply, _ = invoke(monkeypatch, [
        call("present_files", items=[{"target": "report.docx"}]), AIMessage(content="已交付")
    ], "用文件卡片交付 report.docx")
    assert reply == "已交付"


def test_clickable_citations_do_not_require_browser_interaction():
    check = TurnCheck("列出原文的可点击链接", set(), False)
    assert not check.pending


def test_named_project_reference_keeps_its_local_scope(monkeypatch):
    from cortex.tools import search_pro
    search = AsyncMock()
    monkeypatch.setattr(search_pro, "_search", search)
    reply, _ = invoke(monkeypatch, [AIMessage(content="没有找到对应条款")],
                      "根据南园项目资料，核实报销标准。")
    assert reply == "没有找到对应条款"
    search.assert_not_called()


def test_wrong_output_is_not_acknowledged_with_ok(monkeypatch):
    reply, retried = invoke(monkeypatch, [
        call("write", path="other.txt", content="draft"), AIMessage(content="OK")
    ], "创建 result.txt，完成后只回复 OK")
    assert not retried and "result.txt" in reply and reply != "OK"


def test_invalid_binary_write_cannot_replace_office_file(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    (root / "report.xlsx").write_bytes(b"previous")
    reply, _ = invoke(monkeypatch, [
        call("write", path="report.xlsx", content="not a spreadsheet"), AIMessage(content="已写入")
    ], "创建 report.xlsx，用文件卡片交付 report.xlsx")
    assert "未能核实" in reply and (root / "report.xlsx").read_bytes() == b"previous"


def test_success_flag_requires_evidence_even_in_json_mode(monkeypatch):
    reply, retried = invoke(monkeypatch, [
        call("write", path="other.txt", content="wrong"),
        AIMessage(content='{"success":true}')
    ], "写入 result.txt，仅返回 JSON")
    assert not retried and "result.txt" in json.loads(reply)["error"]


def test_negative_verification_is_preserved():
    check = TurnCheck("运行 `pytest -q`", set(), False)
    check.observe("exec", {"command": "pytest -q", "exitCode": 1}, False)
    assert not check.unsupported("测试没有通过，缺少依赖。")
    assert not check.unsupported("未能完成测试。")


def test_successful_card_is_not_repeated_to_fix_different_path(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    (root / "other.txt").write_text("other")
    reply, retried = invoke(monkeypatch, [
        call("present_files", items=[{"target": "other.txt"}]),
        AIMessage(content="已交付")
    ], "用文件卡片交付 report.txt")
    assert "report.txt" in reply and not retried


def test_quoted_history_search_retries_without_quotes_within_scope(monkeypatch):
    stores.record_conversation("tester", "allowed", "月台交接记录", "编号 Q-72")
    stores.record_conversation("tester", "private", "月台交接记录", "编号 XX")
    results = []
    reply, _ = invoke(monkeypatch, [
        call("conversation_search", query='"月台交接"', threads=["allowed"]),
        AIMessage(content="Q-72")
    ], "搜索其他会话里的「月台交接」", results=results)
    assert reply == "Q-72"
    result = json.loads(results[-1])
    assert [hit["threadId"] for hit in result["hits"]] == ["allowed"]


@pytest.mark.parametrize("generated", [True, False])
def test_office_creation_needs_a_new_valid_artifact(monkeypatch, tmp_path, generated):
    from docx import Document
    root = tmp_path / "tester"
    root.mkdir(exist_ok=True)
    path = root / "delivery.docx"
    Document().save(path)

    async def generate(*args):
        if generated:
            document = Document()
            document.add_paragraph("合同")
            document.save(path)
        return {"command": "python generate.py", "exitCode": 0}

    monkeypatch.setattr(exec_tool, "exec_in_workspace", generate)
    monkeypatch.setattr(config, "APPROVAL_TOOLS", set())
    reply, _ = invoke(monkeypatch, [
        call("exec", command="python generate.py"),
        call("present_files", items=[{"target": "delivery.docx"}]),
        AIMessage(content="已创建并交付")
    ], "创建 delivery.docx，用文件卡片交付 delivery.docx")
    assert (reply == "已创建并交付") is generated
    if not generated:
        assert "未能核实" in reply


def test_named_generate_requires_the_requested_spreadsheet():
    check = TurnCheck("生成 report.xlsx", set(), False)
    check.observe("write", {"path": "script.py"}, False)
    assert check.unsupported("已生成") and "report.xlsx" in check.note()


def test_delivery_failure_blocks_even_unnamed_success():
    check = TurnCheck("用文件卡片交付结果", set(), False)
    check.observe("present_files", {"items": [{"archiveError": "failed"}]}, False)
    assert check.unsupported("已交付")


def test_failed_page_never_triggers_an_automatic_retry_or_rewrite(monkeypatch):
    from cortex.tools import fetch as web
    url = "https://agency.example.org/gone"
    fetch = AsyncMock(return_value={"ok": False, "url": url, "note": "HTTP 404", "content": ""})
    monkeypatch.setattr(web, "_fetch_page", fetch)
    answer = "这个链接已失效。"
    reply, retry = invoke(monkeypatch, [call("fetchWeb", url=url), AIMessage(content=answer)],
                          f"请打开原文 {url}")
    fetch.assert_awaited_once()
    assert reply == answer and not retry


@pytest.mark.parametrize("request_text", ["不要联网，解释温差。", "只看 https://example.org/a"])
def test_direct_fetch_cannot_escape_requested_scope(monkeypatch, request_text):
    from cortex.tools import fetch as web
    fetch = AsyncMock()
    monkeypatch.setattr(web, "_fetch_page", fetch)
    results = []
    invoke(monkeypatch, [call("fetchWeb", url="https://example.org/other"), AIMessage(content="完成")],
           request_text, results=results)
    fetch.assert_not_awaited()


def test_simple_fact_can_be_answered_without_classifier(monkeypatch):
    answer = "月球是地球的天然卫星。"
    reply, retry = invoke(monkeypatch, [AIMessage(content=answer)], "地球的天然卫星是什么？")
    assert reply == answer and not retry


def test_curl_uses_existing_command_approval(monkeypatch):
    approval = AsyncMock(return_value=False)
    run = AsyncMock()
    monkeypatch.setattr(exec_tool.approval, "wait_decision", approval)
    monkeypatch.setattr(exec_tool, "exec_in_workspace", run)
    command = "curl -fsS https://example.org/"
    invoke(monkeypatch, [call("exec", command=command), AIMessage(content="已取消。")], "只用curl 读取 https://example.org/")
    approval.assert_awaited_once()
    run.assert_not_called()


def test_fetch_links_come_from_the_article_without_opening_them():
    from cortex.tools.fetch import _page_links
    html = """<nav><a href="/nav">Menu</a></nav><main>
        <a href="details">Product details</a><a href="javascript:bad()">Bad</a>
        <a href="https://localhost/">Local</a><a href="#same">Same</a></main>"""
    assert _page_links(html, "https://example.org/news/") == {
        "https://example.org/news/details": "Product details"}


def test_direct_fetch_rechecks_private_redirects(monkeypatch):
    import httpx
    from cortex.tools import fetch as web
    requests = []
    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"location": "http://127.0.0.1/private"})
    async def run():
        dns = AsyncMock(return_value=[(2, 1, 6, "", ("93.184.216.34", 80))])
        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", dns)
        client = httpx.AsyncClient
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
        return await web.fetchWeb.ainvoke({"url": "http://example.org/page"})
    assert not asyncio.run(run())["ok"]
    assert requests == ["http://example.org/page"]


@pytest.mark.parametrize("body, ok", [(b'{"answer":42}', True), (b"%PDF-1.7\x00", False)])
def test_direct_fetch_short_text_and_binary(monkeypatch, body, ok):
    import httpx
    from cortex.tools import fetchWeb

    async def run():
        dns = AsyncMock(return_value=[(2, 1, 6, "", ("93.184.216.34", 443))])
        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", dns)
        client = httpx.AsyncClient
        transport = httpx.MockTransport(lambda req: httpx.Response(200, content=body))
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=transport, **kw))
        return await fetchWeb.ainvoke({"url": "https://example.org/item"})

    result = asyncio.run(run())
    assert result["ok"] is ok
    assert result["content"] == (body.decode() if ok else "")


def test_search_pro_returns_sources_in_a_single_tool_call(monkeypatch):
    import httpx
    from cortex.agents.tool_context import selected_names

    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test-key")
    assert "webSearch" in selected_names("联网查一下最新版本", coordinator_tools())
    posts = []

    async def post(client, url, *, headers, json):
        posts.append((url, headers, json))
        return httpx.Response(200, request=httpx.Request("POST", url), json={"search_result": [
            {"title": "Release", "link": "https://example.org/blog", "content": "Version 2", "publish_date": "2026-01-01"},
            {"title": "Bad", "link": "javascript:alert(1)"}
        ]})

    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    md, results = {}, []
    answer = "版本为 2。[发布说明](https://example.org/blog)"
    reply, retry = invoke(monkeypatch, [call("webSearch", query="version"), AIMessage(content=answer)],
                          "联网查一下最新版本", metadata=md, results=results, webSearch=True)
    assert reply == answer and not retry and "research" not in md
    assert len(posts) == 1
    url, headers, body = posts[0]
    assert url == "https://open.bigmodel.cn/api/paas/v4/web_search"
    assert headers["Authorization"] == "Bearer test-key"
    assert body["search_query"] == "version" and body["search_engine"] == "search_pro"
    assert body["search_intent"] is False and "messages" not in body
    assert "test-key" not in results[0]
    hits = json.loads(results[0])
    assert len(hits) == 1 and hits[0]["snippet"] == "Version 2" and hits[0]["url"] == "https://example.org/blog"


@pytest.mark.parametrize("text, enabled", [
    ("不要联网，回答问题", True), ("只看 https://example.org/", True), ("请帮我联网查一下", False),
])
def test_search_pro_cannot_escape_the_selected_scope(monkeypatch, text, enabled):
    from cortex.tools import search_pro
    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test-key")
    search = AsyncMock()
    monkeypatch.setattr(search_pro, "_search", search)
    invoke(monkeypatch, [call("webSearch", query="version"), AIMessage(content="完成")], text, webSearch=enabled)
    search.assert_not_awaited()


def test_web_search_off_also_disables_page_fetch(monkeypatch):
    from cortex.tools import fetch
    get = AsyncMock()
    monkeypatch.setattr(fetch, "_fetch_page", get)
    invoke(monkeypatch, [call("fetchWeb", url="https://example.org/"), AIMessage(content="完成")],
           "请读取 https://example.org/", webSearch=False)
    get.assert_not_awaited()


def test_search_pro_is_optional_and_never_echoes_provider_errors(monkeypatch):
    import httpx
    from cortex.tools import webSearch
    monkeypatch.setattr(config, "ZHIPU_API_KEY", "")
    assert webSearch not in coordinator_tools()
    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test-key")
    post = AsyncMock(return_value=httpx.Response(401, request=httpx.Request("POST", "https://example.org"),
                                                json={"error": {"message": "test-key"}}))
    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    result = asyncio.run(webSearch.ainvoke({"query": "version"}))
    assert result["ok"] is False and "test-key" not in str(result)
    post.assert_awaited_once()


@pytest.mark.parametrize("command", ["npm test", "pnpm test", "`pnpm test`", "pytest -q", "go test ./..."])
def test_unexecuted_checks_are_not_published(monkeypatch, command):
    reply, retry = invoke(monkeypatch, [AIMessage(content="全部通过。")] * 2,
                          f"请运行 {command} 并报告结果。")
    assert retry and "未能核实" in reply and command.strip("`") in reply


def test_repair_only_dispatches_missing_check_after_real_write(monkeypatch, tmp_path):
    execute = AsyncMock(return_value={"command": "pnpm test", "exitCode": 0})
    monkeypatch.setattr(exec_tool, "exec_in_workspace", execute)
    approved = AsyncMock(return_value=True)
    monkeypatch.setattr(exec_tool.approval, "wait_decision", approved)
    md = {}
    reply, retry = invoke(monkeypatch, [
        call("write", path="a.txt", content="first"), AIMessage(content="全部完成"),
        call("write", path="a.txt", content="second"), call("exec", command="pnpm test"),
        AIMessage(content="测试通过")], "写入 a.txt，然后运行 pnpm test", metadata=md)
    assert retry and reply == "测试通过"
    assert (tmp_path / "tester/a.txt").read_text() == "first"
    execute.assert_awaited_once()
    approved.assert_awaited_once()
    assert md["acceptance"]["status"] == "checked"


def test_failed_command_is_not_automatically_repeated(monkeypatch):
    execute = AsyncMock(return_value={"command": "pnpm test", "exitCode": 1})
    monkeypatch.setattr(exec_tool, "exec_in_workspace", execute)
    reply, retry = invoke(monkeypatch, [call("exec", command="pnpm test"), AIMessage(content="测试通过")],
                          "请运行 pnpm test", autoApprove=True)
    assert not retry and "未能核实" in reply
    execute.assert_awaited_once()


@pytest.mark.parametrize("wrong", ['{"name":"A"}', '{"name":"A","price":true}', '{"name":"A","price":"3"}'])
def test_missing_or_wrong_json_field_triggers_answer_only_repair(monkeypatch, wrong):
    md = {}
    reply, retry = invoke(monkeypatch, [AIMessage(content=wrong), AIMessage(content='{"name":"A","price":3.00}')],
                          "仅返回 JSON，必填字段 name 和 price，price 必须为数字。", metadata=md)
    assert retry and reply == '{"name":"A","price":3.00}'
    assert md["acceptance"]["corrections"] == ["output"]


def test_invalid_json_file_never_archived_before_correction(monkeypatch, tmp_path):
    results = []
    reply, _ = invoke(monkeypatch, [
        call("write", path="product.json", content='{"name":"A"}'),
        call("write", path="product.json", content='{"name":"A","price":3}'),
        AIMessage(content="已写入")], "请写入 product.json，内容必须包含 name 和 price 两个字段。", results=results)
    assert reply == "已写入" and "缺少字段 price" in results[0]
    assert (tmp_path / "tester/product.json").read_text() == '{"name":"A","price":3}'
    assert json.loads(results[1])["version"] == 1


def test_explicit_terms_in_edit_checked_before_commit(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir()
    (root / "memo.md").write_text("草稿")
    reply, _ = invoke(monkeypatch, [call("edit", path="memo.md", old_string="草稿", new_string="无关内容"),
                                   AIMessage(content="已更新")], "修改 memo.md，正文必须包含「总结」和「建议」。")
    assert "未能核实" in reply and (root / "memo.md").read_text() == "草稿"


def test_filtered_csv_repaired_against_full_input(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir()
    (root / "one.csv").write_text("team,amount,status\nA,2,paid\nA,3,void\nB,0.01,paid\nB,0.02,paid\n")
    md = {}
    reply, _ = invoke(monkeypatch, [
        call("read", path="one.csv"), call("write", path="total.csv", content="team,amount\nA,999\nB,0"),
        AIMessage(content="已保存")],
        "读取 one.csv，筛选 status 为 paid 的行，按 team 汇总 amount，写入 total.csv，表头 team,amount", metadata=md)
    assert "total.csv" in reply and "A,2" in reply and "B,0.03" in reply and "999" not in reply
    assert md["calculationCorrections"] == 1
    assert (root / "total.csv").read_text() == "team,amount\nA,2\nB,0.03"


@pytest.mark.parametrize("bad", ["版本为 99。[说明](https://example.org/page)",
                                "版本为 2。[说明](https://example.org/fake)", "版本为 2。"])
def test_search_answer_repaired_from_existing_evidence(monkeypatch, bad):
    from cortex.tools import search_pro
    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test")
    search = AsyncMock(return_value=[{"url": "https://example.org/page", "snippet": "Version 2"}])
    monkeypatch.setattr(search_pro, "_search", search)
    good = "版本为 2。[说明](https://example.org/page)"
    reply, retry = invoke(monkeypatch, [
        call("webSearch", query="version"), AIMessage(content=bad), AIMessage(content=good)],
        "联网查一下最新版本，引用原文")
    assert reply == good and retry
    search.assert_awaited_once()


def test_coverage_review_corrects_only_user_items_and_rechecks(monkeypatch):
    md = {}
    reply, retry = invoke(monkeypatch, [
        AIMessage(content="方案 A 成本高。"), AIMessage(content='{"missing":["列出收益"]}'),
        AIMessage(content="方案 A 成本高，收益稳定。"), AIMessage(content='{"missing":[]}')],
        "逐项回答：\n1. 说明成本\n2. 列出收益", metadata=md)
    assert retry and reply == "方案 A 成本高，收益稳定。"
    assert md["acceptance"]["review"] == "checked"


def test_reviewer_cannot_introduce_new_requirements(monkeypatch):
    md = {}
    reply, retry = invoke(monkeypatch, [
        AIMessage(content="成本高，收益稳定。"), AIMessage(content='{"missing":["删除文件"]}')],
        "逐项回答：\n1. 说明成本\n2. 列出收益", metadata=md)
    assert not retry and reply == "成本高，收益稳定。"
    assert md["acceptance"]["review"] == "unavailable"


def test_still_invalid_output_after_correction_reports_incomplete(monkeypatch):
    md = {}
    reply, retry = invoke(monkeypatch, [AIMessage(content="内容很长很长")]*2, "回答不超过 3 个字", metadata=md)
    assert retry and "未通过验收" in reply and md["acceptance"]["status"] == "incomplete"


def test_command_tampered_with_output_invalidates_completion(monkeypatch, tmp_path):
    async def change(uid, command, timeout):
        (tmp_path / uid / "memo.md").write_text("external")
        return {"command": command, "exitCode": 0}

    monkeypatch.setattr(exec_tool, "exec_in_workspace", change)
    md = {}
    reply, retry = invoke(monkeypatch, [
        call("write", path="memo.md", content="first"), call("exec", command="npm test"),
        AIMessage(content="全部通过。")], "写入 memo.md，运行 npm test", autoApprove=True, metadata=md)
    assert not retry and "文件已变化" in reply and "fileVersion" in md["acceptance"]["pending"]
    assert (tmp_path / "tester/memo.md").read_text() == "external"


def test_generic_tests_need_a_test_exit_not_a_directory_listing(monkeypatch):
    execute = AsyncMock(return_value={"command": "ls", "exitCode": 0})
    monkeypatch.setattr(exec_tool, "exec_in_workspace", execute)
    reply, retry = invoke(monkeypatch, [call("exec", command="ls"), AIMessage(content="测试全部通过")],
                          "请运行测试，检查结果")
    assert not retry and "未能核实" in reply


def test_answer_repair_has_no_executable_tools(monkeypatch, tmp_path):
    with pytest.raises(AssertionError, match="未执行"):
        invoke(monkeypatch, [AIMessage(content='{}'), call("write", path="unexpected.txt", content="x")],
               "仅返回 JSON，必填字段 name")
    assert not (tmp_path / "tester/unexpected.txt").exists()


def test_repair_does_not_repeat_completed_checks_or_launch_other_commands(monkeypatch):
    async def execute(uid, command, timeout):
        return {"command": command, "exitCode": 0}

    spy = AsyncMock(side_effect=execute)
    monkeypatch.setattr(exec_tool, "exec_in_workspace", spy)
    reply, retry = invoke(monkeypatch, [
        call("exec", command="pytest -q"), AIMessage(content="检查通过"),
        call("exec", command="pytest -q"), call("exec", command="npm run build"),
        AIMessage(content="全部通过")], "运行 pytest -q 和 npm test", autoApprove=True)
    assert retry and "未能核实" in reply
    spy.assert_awaited_once()


def test_new_file_validation_failure_prompts_a_scoped_repair(monkeypatch, tmp_path):
    results = []
    reply, retry = invoke(monkeypatch, [
        call("write", path="item.json", content='{"name":"A"}'), AIMessage(content="已写入"),
        call("write", path="other.json", content='{}'),
        call("write", path="item.json", content='{"name":"A","price":3}'), AIMessage(content="已写入")],
        "写入 item.json，必填字段 name 和 price，值分别是 A 和 3。", results=results)
    assert retry and reply == "已写入" and "缺少字段" in results[0]
    assert (tmp_path / "tester/item.json").read_text() == '{"name":"A","price":3}'
    assert not (tmp_path / "tester/other.json").exists()


def test_validation_failure_never_retries_over_an_existing_file(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir()
    (root / "item.json").write_text("original")
    reply, retry = invoke(monkeypatch, [
        call("write", path="item.json", content='{"name":"A"}'), AIMessage(content="已写入")],
        "写入 item.json，必填字段 name 和 price，值分别是 A 和 3。")
    assert not retry and "未能核实" in reply
    assert (root / "item.json").read_text() == "original"


def test_missing_explicit_search_repaired_without_other_tools(monkeypatch, tmp_path):
    from cortex.tools import search_pro
    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test")
    search = AsyncMock(return_value=[{"url": "https://example.org/page", "snippet": "Version 2"}])
    monkeypatch.setattr(search_pro, "_search", search)
    good = "版本为 2。[说明](https://example.org/page)"
    reply, retry = invoke(monkeypatch, [
        AIMessage(content="版本为 99。"), call("write", path="extra.md", content="bad"),
        call("webSearch", query="version"), AIMessage(content=good)], "联网查一下最新版本，引用原文")
    assert retry and reply == good
    search.assert_awaited_once()
    assert not (tmp_path / "tester/extra.md").exists()


def test_corrected_answer_is_only_visible_and_persisted_answer(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient
    from app import app
    from cortex import agui_bridge

    class Model(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            return self

    for name in ("TASK_DB", "PROJECT_DB", "ARTIFACT_DB"):
        monkeypatch.setattr(config, name, tmp_path / name)
    monkeypatch.setattr(agui_bridge, "resolve_identity", AsyncMock(return_value=("tester", "Tester", True)))
    final = '{"name":"apple","price":5}'
    model = Model(responses=[AIMessage(content='{"name":"wrong"}'), AIMessage(content=final)])
    monkeypatch.setattr(coordinator.llm, "main_model", lambda: model)
    body = {"threadId": "corrected", "runId": "repair", "messages": [
        {"role": "user", "content": "仅返回 JSON，必填字段 name 和 price。名称 apple，价格 5。"}]}

    with TestClient(app) as client:
        for method in ("agent/run", "agent/connect"):
            response = client.post("/copilotkit", json={"method": method, "body": body})
            assert response.status_code == 200
            events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
            if method == "agent/run":
                assert events[-1]["metadata"]["acceptance"]["retried"]
            assert "wrong" not in response.text
            assistants = {e["messageId"] for e in events if e["type"] == "TEXT_MESSAGE_START" and e["role"] == "assistant"}
            assert "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT"
                           and e["messageId"] in assistants) == final
    assert stores.thread_turns("tester", "corrected")[-1]["text"] == final


def test_corrected_csv_is_also_the_published_and_persisted_answer(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    (root / "source.csv").write_text("team,amount,status\nA,1,paid\nB,720,paid\nB,282,void\n")
    answer, _ = invoke(monkeypatch, [
        call("read", path="source.csv"),
        call("write", path="out.csv", content="team,amount\nA,1\nB,1002\n"),
        AIMessage(content="已写入 out.csv，B 合计 1002。")],
        "读取 source.csv，筛选 status 为 paid 的行，按 team 汇总 amount，写入 out.csv，表头 team,amount")
    assert "1002" not in answer and "B,720" in answer
    assert (root / "out.csv").read_text() == "team,amount\nA,1\nB,720\n"


def test_memory_update_and_deletion_require_the_corresponding_action():
    for request, expected, wrong in [
            ("请把长期记忆中的称呼改为小栩。", "save", "delete"),
            ("删除长期记忆中的称呼，再列出当前记忆。", "delete", "save")]:
        check = TurnCheck(request, set(), False)
        for action in ("list", wrong):
            check.observe("userMemory", {"action": action, "ok": True}, False)
            assert check.unsupported("已删除") and "userMemory" in check.pending
        check.observe("userMemory", {"action": expected, "ok": True}, False)
        assert not check.pending


def test_nickname_query_does_not_substitute_account_display_name(monkeypatch):
    from cortex.agents.prompts import build_prompt
    monkeypatch.setattr(identity, "user_name", lambda: "display-name")
    assert "display-name" not in build_prompt("我的称呼是什么？")
    assert "display-name" in build_prompt("我登录的账号叫什么？")


@pytest.mark.parametrize("mode", ["read", "cross_check", "retry", "failed", "no_source", "unsafe"])
def test_readonly_reviewer_notes_do_not_certify_batch(monkeypatch, mode):
    async def review(prompt, tools, instructions, *, evidence):
        if mode != "read":
            evidence.extend(dict(tool=name, ok=True) for name in ("glob", "grep", "project_search"))
        if mode != "no_source":
            evidence.append(dict(tool="read", path=prompt, ok=mode != "failed"))
        if mode == "unsafe":
            evidence.append(dict(tool="exec", ok=True))
        return f"{prompt} 第 2 行配送=3天，无法与外部数据核对"

    monkeypatch.setattr(delegate, "_run_agent", review)
    md = {}
    rejected = [call("subtasks", tasks=[dict(task=path, role="reviewer", expected_files={path: "bad"})
                                        for path in ("old.txt", "new.txt")])] if mode == "retry" else []
    reply, _ = invoke(monkeypatch, [
        *rejected,
        call("subtasks", tasks=[dict(task=path, role="reviewer") for path in ("old.txt", "new.txt")]),
        AIMessage(content="全部完成")], "请用 subtasks 只读审阅 old.txt 和 new.txt", metadata=md)
    assert md["acceptance"]["status"] == "incomplete" and "全部完成" not in reply
    if mode == "retry":
        assert "此前的委派" in reply
    if mode not in {"read", "cross_check", "retry"}:
        assert "配送=3天" not in reply
    else:
        assert "尚未独立核验" in reply and "old.txt 第 2 行" in reply and "new.txt 第 2 行" in reply


def test_verified_csv_receipt_excludes_invented_counts_and_links(monkeypatch):
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir()
    (root / "source.csv").write_text("team,amount\nA,12\nA,8\n")
    reply, _ = invoke(monkeypatch, [
        call("read", path="source.csv"),
        call("write", path="out.csv", content="team,amount\nA,20\n"),
        AIMessage(content="每组 40 行，已写入 [out.csv](https://workspace/out.csv)")],
        "读取 source.csv，按 team 汇总 amount，写入 out.csv，表头 team,amount")
    assert "A,20" in reply and "out.csv" in reply
    assert "40" not in reply and "https:" not in reply and "纠正" not in reply
