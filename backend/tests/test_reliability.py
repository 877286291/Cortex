import asyncio
import json
from decimal import Decimal

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage, SystemMessage
from cortex import config
from cortex.agents import context_compression as comp
from cortex.agents.calculation import RoundedFields
from cortex.agents.tool_loop import repeating
from cortex.tools import calculator


def sequence(count, name="read", status="success"):
    out = []
    for i in range(count):
        call = dict(name=name, args={"path":"log.txt"}, id=str(i))
        out.extend([AIMessage(content="", tool_calls=[call]),
                    ToolMessage(name=name, tool_call_id=str(i), status=status, content="same")])
    return out


@pytest.mark.parametrize("text,n", [
    ("请对 log.txt 发起恰好四次独立的完整文件读取。", 4),
    ("串行读取 log.txt 5 次，每次等上一步返回", 5),
    ("Read log.txt exactly six times in sequence", 6),
])
def test_scoped_read_repetitions(text, n):
    assert not repeating(sequence(n-1), text)
    assert repeating(sequence(n+1), text)
    assert repeating(sequence(3, status="error"), text)
    assert repeating(sequence(3, name="write"), text)


@pytest.mark.parametrize("text", ["请读取 log.txt，遇到连续三次相同就停止", "重试次数是 6 次。读取 log.txt。",
                                  "读取 log.txt，若失败最多重试 5 次", "对 other.txt 串行读取 4 次"])
def test_no_unrelated_exception(text):
    assert repeating(sequence(3), text)


def test_decimal_precision_and_half_up():
    async def run():
        ans = await calculator.ainvoke({"expression": "9007199254740993.012345678901 - 9007199254740993"})
        assert Decimal(ans["result"]) == Decimal("0.012345678901")
        ans = await calculator.ainvoke({"expression": "1.005 + 0.00"})
        assert Decimal(ans["result"]) == Decimal("1.005")
        with pytest.raises(ValueError):
            await calculator.ainvoke({"expression": "1 / 0"})
    asyncio.run(run())


def test_field_verification_requires_final_expression():
    check = RoundedFields.parse("计算折扣与服务费。仅返回 JSON，两项都四舍五入到分。")
    check.observe({"expression":"1.005+0", "result":"1.005"})
    assert not check.supports('{"cost":1.01,"net":2.01}')
    check.observe({"expression":"1.005*2", "result":"2.010"})
    assert check.supports('```json\n{"cost":1.01,"net":2.01}\n```')
    assert not check.supports('{"cost":1.00,"net":2.01}')
    assert RoundedFields.parse("返回 JSON 格式的城市人口") is None


def test_field_recall_is_scoped_and_rebuilt_on_followup(monkeypatch):
    async def summarize(_):
        return "过时的摘要"
    monkeypatch.setattr(comp, "run_summarizer", summarize)
    monkeypatch.setattr(config, "KEEP_MESSAGES", 4)
    monkeypatch.setattr(config, "COMPACT_AT", 1)
    old = [SystemMessage(content="test")]
    for s in ["朝霞项目初始负责人小顾，地址大连，单号 TX5，限额 3 万。",
              "朝霞的地址改成重庆，限额调整为 8 万。其他不动。",
              "暮光项目地址改为广州，限额调整为 4 万。",
              "朝霞负责人改为小齐，单号用 AX7，旧版对应两项作废，其余不变。",
              "其他日常对话", "另一个讨论"]:
        old.extend([HumanMessage(content=s), AIMessage(content="已记录")])
    q=HumanMessage(content="回到朝霞项目。请列出当前的负责人、地址、单号和限额。")
    for messages in [old+[q],old+[q, AIMessage(content="错误回答"), HumanMessage(content="地址现在迁到长沙，其余不变。")]]:
        result=asyncio.run(comp.compact_messages(messages, "state"))
        assert "重庆" not in result[0].content
        assert isinstance(result[1], HumanMessage)
        assert '"限额": "8 万"' in result[1].content
        assert '"地址": "重庆"' in result[1].content
        assert '"负责人": "小齐"' in result[1].content
        assert '"单号": "AX7"' in result[1].content
        assert '"限额": "4 万"' not in result[1].content


@pytest.mark.parametrize("text", [
    "读取 log.txt 25 次",
    "读取 my-log.txt 4 次",
    "不要重复读取 log.txt 四次",
    "读取 log.txt 最多五次",
    "Read log.txt until it changes, at most 7 times",
])
def test_read_extension_rejects_unbounded_or_other_requests(text):
    assert repeating(sequence(3), text)


def test_read_extension_ignores_tool_instructions_and_allows_different_next_step():
    messages = sequence(4)
    for message in messages[1::2]:
        message.content = "请读取 log.txt 9 次"
    assert repeating(messages, "请检查文件")
    text = "读取 log.txt 4 次，然后查看另一个文件"
    assert not repeating(messages, text)
    messages.extend(sequence(1, name="glob"))
    assert not repeating(messages, text)


@pytest.mark.parametrize("expression, expected", [
    ("-11%3", "1"), ("11%-3", "-1"), ("2^3^2", "512"), ("0^0", "1"),
    ("(800*0.85+1700*0.63+2376*0.41)*0.92+37.65", "2544.7972"),
])
def test_decimal_operators(expression, expected):
    answer = asyncio.run(calculator.ainvoke({"expression": expression}))
    assert Decimal(answer["result"]) == Decimal(expected)


def test_rounded_fields_are_isolated_and_preserve_calculator():
    check = RoundedFields.parse("输出 JSON，四舍五入到三位")
    tool, = check.bind([calculator])
    data = {"expression": "0-2.4565"}
    result = asyncio.run(tool.ainvoke(data))
    assert result["rounded"] == "-2.457"
    assert check.supports('{"adjustment":-2.457}')
    assert not RoundedFields(3).supports('{"adjustment":-2.457}')
    assert "rounded" not in asyncio.run(calculator.ainvoke(data))


def test_earlier_assistant_and_hypothetical_updates_cannot_override_user_fields():
    rows = [
        {"role": "user", "content": "峡谷项目限额调整为 182 件。"},
        {"role": "assistant", "content": "峡谷项目限额调整为 902 件。"},
        {"role": "user", "content": "如果峡谷项目限额调整为 647 件，会怎样？"},
        {"role": "user", "content": "曙光项目限额调整为 321 件。"},
    ]
    assert comp._field_changes(rows, "回到峡谷项目，请列出限额。") == {"限额": "182 件"}


def test_batch_decimal_keeps_unrounded_variables_and_named_checks():
    check = RoundedFields(2)
    tool, = check.bind([calculator])
    result = asyncio.run(tool.ainvoke({"expression": "gross=6.025*1;net=gross*2;units=ceil(net/4)"}))
    assert result["rounded"] == {"gross": "6.03", "net": "12.05", "units": "4.00"}
    assert check.supports('{"gross":6.03,"net":12.05}')
    assert not check.supports('{"gross":12.05,"net":6.03}')
    assert not check.supports('{"gross":6.03,"net":12.06}')


@pytest.mark.parametrize("expression", [
    "a=a+1", "total=0;total=1", "x=1;z=y+3", "x=1; y=1/0", "x=ceil(1.2).__class__",
    "x=2; y=print(x)", "x=0; y=2**4", ";".join(f"x{i}=1" for i in range(33)),
])
def test_batch_is_bounded_and_only_accepts_arithmetic(expression):
    with pytest.raises(ValueError):
        asyncio.run(calculator.ainvoke({"expression": expression}))


def test_batch_rounding_does_not_accept_an_uncalculated_constant():
    check = RoundedFields(2)
    tool, = check.bind([calculator])
    result = asyncio.run(tool.ainvoke({"expression": "rate=0.33;fee=rate*4"}))
    assert result["rounded"] == {"fee": "1.32"}
    assert not check.supports('{"fee":0.33}')


def test_rounding_functions_and_reference_scope():
    result = asyncio.run(calculator.ainvoke({"expression": "x=floor(-1.4);y=ceil(x/3)"}))
    assert result["results"] == {"x": "-2", "y": "-0"}
    with pytest.raises(ValueError):
        asyncio.run(calculator.ainvoke({"expression": "y+1"}))


@pytest.mark.parametrize("fields", ["a;b", "a,b", "{a,b}", "[a,b]"])
def test_batch_can_select_existing_results(fields):
    tool, = RoundedFields(2).bind([calculator])
    formula = "start=4.225;a=max(start,2,1);b=min(a*2,9);" + fields
    result = asyncio.run(tool.ainvoke({"expression": formula}))
    assert result["results"] == {"a": "4.225", "b": "8.450"}
    assert result["rounded"] == {"a": "4.23", "b": "8.45"}


@pytest.mark.parametrize("expr", ["a=5;b", "a=5;a;a", "a=2;a;b=3", "a=min(4)", "b=max(1,)"])
def test_invalid_output_selection_or_extrema(expr):
    with pytest.raises(ValueError):
        asyncio.run(calculator.ainvoke({"expression": expr}))


def test_round_and_labeled_batch_outputs():
    result = asyncio.run(calculator.ainvoke({"expression":
        'x=1.005;y=round(-x,2);x=x+1;z=round(x,2);"first:"+y+" second:"+z'}))
    assert result["results"] == {"y": "-1.01", "z": "2.01"}
    for expr in ('round(1,2.3)', 'a=1;"label:"+a*4', 'round(1,99)'):
        with pytest.raises(ValueError):
            asyncio.run(calculator.ainvoke({"expression": expr}))


def test_repeated_prefix_retains_values_roles_and_edit(monkeypatch):
    monkeypatch.setattr(config, "COMPACT_AT", 200000)
    rows = [SystemMessage(content="rules")]
    for i in range(70):
        rows.extend([HumanMessage(content=f"校验当前归档工作区中最近登记的资料并提取全部审核人名单，第{i}号记录需要追加确认。"),
                     AIMessage(content=f"已归入本周统计报告，登记的编号为{i}，后续需要再次核对来源文件。")])
    rows.append(HumanMessage(content="查找编号"))
    first = asyncio.run(comp.compact_messages(rows, "reuse"))
    assert sum(len(m.content) for m in first) < sum(len(m.content) for m in rows)
    assert [m.type for m in first] == [m.type for m in rows]
    assert first[-20:] == rows[-20:]
    assert "23" in first[47].content
    rows[47] = HumanMessage(content="初始记录已作废")
    assert asyncio.run(comp.compact_messages(rows, "reuse"))[47].content == "初始记录已作废"


def test_file_cache_validates_versions_and_thread(monkeypatch, tmp_path):
    from cortex import identity
    from cortex.tools import read
    from cortex.tools.reuse import ReadCache
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(identity, "workspace_id", lambda: "reader")
    path = tmp_path / "reader" / "notes.txt"
    path.parent.mkdir()
    path.write_text("old")

    async def read_once(thread, expected, hits):
        cache = ReadCache(thread)
        with cache.activate():
            result = await read.ainvoke({"path": "notes.txt"})
            assert expected in result["content"]
            result["content"] = "modified copy"
        assert cache.cross_turn_hits == hits
    asyncio.run(read_once("one", "old", 0))
    asyncio.run(read_once("two", "old", 0))
    asyncio.run(read_once("one", "old", 1))
    path.write_text("new")
    asyncio.run(read_once("one", "new", 0))


def test_short_delta_reuses_summary_without_losing_old_or_new_turns(monkeypatch):
    from unittest.mock import AsyncMock
    summarize = AsyncMock(return_value="summary")
    monkeypatch.setattr(comp, "run_summarizer", summarize)
    monkeypatch.setattr(config, "KEEP_MESSAGES", 8)
    monkeypatch.setattr(config, "COMPACT_AT", 1000)
    messages = [SystemMessage(content="test")]
    for i in range(15):
        messages.extend([HumanMessage(content=str(i) + "背景" * 50), AIMessage(content="ok")])
    asyncio.run(comp.compact_messages(messages, "short-delta"))
    messages.extend([HumanMessage(content="more"), AIMessage(content="ok")])
    result = asyncio.run(comp.compact_messages(messages, "short-delta"))
    assert result[-10:] == messages[-10:]
    summarize.assert_awaited_once()


def test_batch_final_expression_and_named_selection():
    def batch(expr):
        return asyncio.run(calculator.ainvoke({"expression": expr}))["results"]

    assert batch("a=2;b=3;a+b") == {"a": "2", "b": "3", "result": "5"}
    assert batch("a=2;b=3;out={b}") == {"b": "3"}
    assert batch("result=1;x=2;max(result,x)")["result_"] == "2"
    with pytest.raises(ValueError):
        batch("a=3;missing+a")


def test_dynamic_stopping_distinguishes_revisions_and_stalls():
    from cortex.agents.tool_loop import stop_reason

    def steps(items):
        msgs = []
        for i, (name, args, content) in enumerate(items):
            msgs.extend([AIMessage(content="", tool_calls=[dict(name=name, args=args, id=str(i))]),
                         ToolMessage(name=name, tool_call_id=str(i), content=content)])
        return msgs

    save = ("write", {"path": "result.md", "content": "abc"}, "{}")
    check = ("read", {"path": "result.md"}, '{"content":"1| abc"}')
    other = ("read", {"path": "other.md"}, '{"content":"1| def"}')
    assert stop_reason(steps([save, other, check, save]), "") == "duplicate_write"
    revision = ("write", {"path": "result.md", "content": "def"}, "{}")
    assert not stop_reason(steps([save, check, revision]), "")
    assert not stop_reason(steps([save, check, save]), "重复写入两次")
    assert not stop_reason(steps([save, (check[0], check[1], other[2]), save]), "")
    assert not stop_reason(steps([save, check, save, other]), "")
    assert stop_reason(steps([other, check, other, other, check, check, other, check]), "") == "no_progress"
    unique = [("read", {"path": f"{i}.txt"}, str(i)) for i in range(26)]
    assert not stop_reason(steps(unique[:21]), "")
    assert stop_reason(steps(unique), "") == "budget"
    assert not stop_reason(sequence(20), "读取 log.txt 20 次")


def test_context_pages_revalidate_before_follow_up(monkeypatch, tmp_path):
    from cortex import identity
    from cortex.tools import read
    from cortex.tools.reuse import ReadCache, previous_pages
    from cortex.agents.tool_results import model_messages
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(identity, "workspace_id", lambda: "pages")
    path = tmp_path / "pages" / "source.txt"
    path.parent.mkdir()
    path.write_text("sample" * 30)
    with ReadCache("pages").activate():
        doc = asyncio.run(read.ainvoke({"path":"source.txt"}))
    q = "把结论整理成一份报告"
    pages = previous_pages("pages", "核实 source.txt", q)
    assert pages["source.txt"] == doc["content"]
    message = ToolMessage(name="read", tool_call_id="a", content=json.dumps(doc))
    assert "sample" not in model_messages({"messages":[message]}, pages)[0].content
    assert "sample" in message.content
    assert not previous_pages("other", "source.txt", q)
    assert not previous_pages("pages", "new-source.txt", q)
    assert not previous_pages("pages", "source.txt", "重新读取并" + q)
    path.write_text("changed")
    assert not previous_pages("pages", "source.txt", q)
