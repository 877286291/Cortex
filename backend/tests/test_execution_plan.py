import asyncio
import errno
import json
from unittest.mock import AsyncMock

import pytest
from fastapi.encoders import jsonable_encoder
from langchain_core.messages import AIMessage
from openpyxl import Workbook

from cortex import background_runs, connectors, files, online_table
from cortex.agents.execution_plan import ExecutionPlan
from cortex.agents.turn_check import TurnCheck, scoped_tools
from cortex.source_errors import SourceError
from cortex.tools import analyze_table, coordinator_tools, read
from test_turn_check import call, invoke, isolated


@pytest.fixture
def root(tmp_path, isolated):
    path = tmp_path / "tester"
    path.mkdir()
    return path


def table(source, **options):
    return asyncio.run(analyze_table.ainvoke(dict(source=source, **options)))


def connected(monkeypatch):
    rows = ["team,amount,status,note"] + [
        f"A,{i},paid,{'PRIVATE' if i > 20 else '-'}" for i in range(1, 61)]
    snapshot = online_table.parse("\n".join(rows).encode(), "csv")
    snapshot.update(kind="csv", name="Sales", url="https://example.org/", path="", fetchedAt="now")
    monkeypatch.setattr(background_runs, "connected_data", lambda: snapshot)
    return snapshot


def test_connected_full_scan_keeps_private_rows_out_of_preview_and_journal(monkeypatch):
    snapshot = connected(monkeypatch)
    assert snapshot["sampleCount"] == 20
    result = table("connected", filters=[dict(column="amount", op="gt", value="20")],
                   group_by=["team"], metrics=["count", "sum:amount"])
    assert result["rowCount"] == 60 and result["matchedRows"] == 40
    assert result["groups"] == [{"group": {"team": "A"}, "metrics": {"count": 40, "sum:amount": "1620"}}]
    for output in (jsonable_encoder(snapshot), connectors.provenance(snapshot), result):
        assert "PRIVATE" not in json.dumps(output)
    with pytest.raises(SourceError, match="连接任务"):
        table("local.csv")
    with pytest.raises(SourceError, match="关联"):
        table("connected", join=dict(source="local.csv", left="team", right="id"))


def test_connected_requires_matching_evidence_before_final(monkeypatch):
    connected(monkeypatch)
    results, metadata = [], {}
    answer, retry = invoke(monkeypatch, [
        call("analyze_table", source="connected", group_by=["team"], metrics=["sum:amount"],
             filters=[dict(column="status", op="eq", value="unpaid")]),
        AIMessage(content="汇总为 0"), call("analyze_table", source="connected", group_by=["team"],
             metrics=["sum:amount"], filters=[dict(column="status", op="eq", value="paid")]),
        AIMessage(content="A 组 1830")],
        "只统计 status 为 paid 的行，按 team 汇总 amount。", metadata=metadata, results=results)
    assert retry and answer == "A 组 1830"
    assert "remaining" in json.loads(results[0])
    assert metadata["acceptance"]["status"] == "checked"
    assert all(s["status"] == "done" for s in metadata["executionPlan"]["steps"])


def test_excel_sheet_selection_and_invalid_cells(root):
    wb = Workbook()
    wb.active.title = "Bad"
    wb.active.append(["amount"])
    wb.active.append(["=1+2"])
    second = wb.create_sheet("Sales")
    second.append(["team", "amount", "extra"])
    second.append(["A", 0.1])
    second.append(["A", 0.2, "ok"])
    wb.save(root / "sales.xlsx")
    result = table("sales.xlsx", sheet="Sales", metrics=["sum:amount", "avg:amount", "missing:extra"])
    assert result["sheets"] == ["Bad", "Sales"]
    assert result["groups"][0]["metrics"] == {"sum:amount": "0.3", "avg:amount": "0.15", "missing:extra": 1}
    with pytest.raises(SourceError, match="公式"):
        table("sales.xlsx")
    with pytest.raises(SourceError, match="请选择"):
        table("sales.xlsx", sheet="Other")


@pytest.mark.parametrize("how,matched", [("inner", 2), ("left", 3)])
def test_join_with_composite_filters_and_duplicate_guard(root, how, matched):
    (root / "items.csv").write_text("id,amount,team\n1,1.2,X\n2,3.4,Y\n3,4.1,X\n")
    (root / "teams.json").write_text('[{"id":1,"team":"A"},{"id":2,"team":"B"}]')
    spec = dict(source="teams.json", how=how, left="id", right="id")
    result = table("items.csv", join=spec, metrics=["max:amount", "min:amount", "distinct:right.team"])
    assert result["join"]["unmatched"] == 1 and result["matchedRows"] == matched
    assert result["groups"][0]["metrics"]["distinct:right.team"] == 2
    conditions = [dict(column="team", op="eq", value="X"), dict(column="amount", op="ge", value="3")]
    assert table("items.csv", filters=conditions, join=spec)["matchedRows"] == matched - 2
    assert table("items.csv", filters=conditions, join=spec, match_any=True)["matchedRows"] == matched
    (root / "teams.json").write_text('[{"id":1},{"id":1}]')
    with pytest.raises(SourceError, match="右表 teams.json.*id.*重复.*唯一"):
        table("items.csv", join=spec)


def test_join_column_errors_identify_the_affected_source(root):
    (root / "items.csv").write_text("team,amount\nA,2\n")
    (root / "teams.csv").write_text("key,region\nA,North\n")
    with pytest.raises(SourceError, match="右表 teams.csv 未找到列.*team.*key"):
        table("items.csv", join=dict(source="teams.csv", left="team", right="team"))
    with pytest.raises(SourceError, match="左表 items.csv 未找到列.*key.*team"):
        table("items.csv", join=dict(source="teams.csv", left="key", right="key"))


def test_bad_analytics_inputs_never_return_partial_totals(root):
    (root / "x.csv").write_text("a\n" + "\n".join(map(str, range(101))))
    with pytest.raises(SourceError, match="100 个分组"):
        table("x.csv", group_by=["a"])
    with pytest.raises(SourceError, match="未找到列"):
        table("x.csv", metrics=["sum:bad"])
    with pytest.raises(SourceError, match="指标"):
        table("x.csv", metrics=["custom:a"])
    with pytest.raises(ValueError, match="workspace"):
        table("../x.csv")
    assert analyze_table in scoped_tools(coordinator_tools(), True)


def test_schema_error_adds_prerequisite_and_blocks_premature_write(root, monkeypatch):
    (root / "data.csv").write_text("team,amount\nA,3\n")
    results, updates, meta = [], [], {}
    answer, _ = invoke(monkeypatch, [
        call("analyze_table", source="data.csv", group_by=["wrong"]),
        call("write", path="result.txt", content="bad"),
        call("analyze_table", source="data.csv", group_by=["team"], metrics=["sum:amount"]),
        call("write", path="result.txt", content="A 3"), AIMessage(content="已写入")],
        "分析 data.csv，按 team 汇总 amount，写入 result.txt", results=results, updates=updates, metadata=meta)
    assert "未找到列" in results[0] and "先完成全表分析" in results[1]
    assert updates[0]["remaining"] == 2
    assert updates[1]["todos"][2]["action"] == "recover_analyze_table"
    assert updates[1]["todos"][0]["after"] == [3]
    assert updates[-1]["remaining"] == 0
    assert meta["executionPlan"]["adjustments"][0]["reason"] == "数据不符合要求"
    assert answer == "已写入" and (root / "result.txt").read_text() == "A 3"


def test_unresolved_join_conflict_survives_final_claim_guard(root, monkeypatch):
    (root / "items.csv").write_text("team,amount\nA,2\n")
    (root / "teams.csv").write_text("key,region\nA,East\nA,West\n")
    md = {}
    reply, _ = invoke(monkeypatch, [
        call("analyze_table", source="items.csv", group_by=["region"], metrics=["sum:amount"],
             join=dict(source="teams.csv", left="team", right="key")),
        AIMessage(content="统计结果为 4"), AIMessage(content="统计结果为 4")],
        "分析 items.csv 和 teams.csv，按 team 和 key 左关联，按 region 汇总 amount", metadata=md)
    assert "teams.csv" in reply and "重复" in reply and "统计结果为 4" not in reply
    assert md["acceptance"]["status"] == "incomplete"


def test_independent_reads_and_unique_path_repair(root, monkeypatch):
    (root / "a.txt").write_text("first")
    (root / "dir").mkdir()
    (root / "dir/b.txt").write_text("second")
    results, updates = [], []
    invoke(monkeypatch, [call("read", path="a.txt"), call("write", path="out.txt", content="too early"),
                         call("read", path="b.txt"), call("write", path="out.txt", content="first second"),
                         AIMessage(content="已写入")],
           "读取 a.txt 和 b.txt，写入 out.txt。", results=results, updates=updates)
    assert updates[0]["todos"][2]["after"] == [1, 2]
    assert updates[1]["todos"][0]["status"] == "done"
    assert "先读取输入文件" in results[1]
    assert json.loads(results[2])["resolvedFrom"] == "b.txt"
    assert updates[-1]["remaining"] == 0


def test_ambiguous_and_explicit_paths_never_guess(root, monkeypatch):
    for folder in ["a", "b"]:
        (root / folder).mkdir()
        (root / folder / "in.txt").write_text("secret")
    tools = coordinator_tools()
    check = TurnCheck("读取 in.txt", set(), False)
    tool = next(t for t in ExecutionPlan("读取 in.txt", check, tools).bind(tools) if t.name == "read")
    with pytest.raises(ValueError, match="同名候选"):
        asyncio.run(tool.ainvoke({"path": "in.txt"}))
    monkeypatch.setattr(files, "glob_files", lambda *_: pytest.fail("unexpected lookup"))
    with pytest.raises(FileNotFoundError):
        asyncio.run(tool.ainvoke({"path": "other/in.txt"}))


@pytest.mark.parametrize("number,expected", [(errno.EBUSY, 2), (errno.EACCES, 1)])
def test_automatic_read_retry_budget(number, expected):
    failing = AsyncMock(side_effect=OSError(number, "not available"))
    tool = read.model_copy(update={"coroutine": failing})
    plan = ExecutionPlan("读取 a.txt", TurnCheck("读取 a.txt", set(), False), [tool])
    wrapped = plan.bind([tool])[0]
    with pytest.raises(OSError):
        asyncio.run(wrapped.ainvoke({"path": "a.txt"}))
    assert failing.await_count == expected
    with pytest.raises(OSError):
        asyncio.run(wrapped.ainvoke({"path": "a.txt"}))
    assert failing.await_count == expected + 1


def test_repair_marks_only_missing_requirement_pending(monkeypatch):
    updates = []
    reply, retry = invoke(monkeypatch, [
        AIMessage(content="成本高"), AIMessage(content='{"missing":["列出收益"]}'),
        AIMessage(content="成本高，收益稳定。"), AIMessage(content='{"missing":[]}')],
        "逐项回答：\n1. 说明成本\n2. 列出收益", updates=updates)
    assert retry and "收益" in reply
    assert [step["status"] for step in updates[1]["todos"]] == ["done", "in_progress", "pending"]
    assert updates[-1]["remaining"] == 0


def test_changed_join_input_invalidates_write(root):
    (root / "data.csv").write_text("team,amount\nA,3\n")
    (root / "info.csv").write_text("code,area\nA,North\n")
    text = "读取 data.csv 和 info.csv，关联并按 area 汇总 amount，写入 report.txt"
    plan = ExecutionPlan(text, TurnCheck(text, set(), False), coordinator_tools())
    tools = {t.name: t for t in plan.bind(coordinator_tools())}
    asyncio.run(tools["analyze_table"].ainvoke(dict(
        source="data.csv", group_by=["area"], metrics=["sum:amount"],
        join=dict(source="info.csv", left="team", right="code"))))
    (root / "info.csv").write_text("code,area\nA,South\n")
    with pytest.raises(ValueError, match="源表发生变化"):
        asyncio.run(tools["write"].ainvoke(dict(path="report.txt", content="North 3")))
    assert not (root / "report.txt").exists()
    assert not plan.analysis


def test_csv_summary_beyond_read_page(root, monkeypatch):
    (root / "data.csv").write_text("team,amount\n" + "A,1\n" * 3000)
    results = []
    invoke(monkeypatch, [call("read", path="data.csv"),
                         call("write", path="sum.csv", content="team,amount\nA,2000\n"),
                         AIMessage(content="已写入")],
           "读取 data.csv，按 team 汇总 amount，写入 sum.csv，表头 team,amount。", results=results)
    assert json.loads(results[0])["groupSum"] == {"A": "3000"}
    assert (root / "sum.csv").read_text() == "team,amount\nA,3000\n"


@pytest.mark.parametrize("summary", ["", " 总计 2,568.00。"])
def test_missing_grand_total_uses_only_filtered_rows(root, monkeypatch, summary):
    (root / "sales.csv").write_text("team,amount,status\nA,856,paid\nB,1712,paid\nC,100,void\n")
    result, _ = invoke(monkeypatch, [
        call("analyze_table", source="sales.csv", group_by=["team"], metrics=["count", "sum:amount"],
             filters=[dict(column="status", op="eq", value="paid")]),
        AIMessage(content="A 组 856，B 组 1712。" + summary)],
        "分析 sales.csv，只统计 status 为 paid 的行，按 team 汇总 amount，并列出各组行数和总金额。")
    assert result.replace(",", "").count("2568") == 1
    assert "2668" not in result
    if not summary:
        assert "命中 2 行" in result


def test_grouped_sum_with_filename_between_columns_requires_verified_result(root, monkeypatch):
    (root / "orders.csv").write_text("team,amount\nA,1\nB,2\n")
    metadata = {}
    invoke(monkeypatch, [
        call("analyze_table", source="orders.csv", group_by=["team"], metrics=["sum:amount"]),
        AIMessage(content="A 组 1，B 组 2。")],
        "请用 analyze_table 按 team 对 orders.csv 汇总 amount，列出每组金额。", metadata=metadata)
    assert metadata["acceptance"]["status"] == "checked"
    assert "analyze_table" in metadata["acceptance"]["checks"]
