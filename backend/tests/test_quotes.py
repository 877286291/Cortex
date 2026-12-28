import asyncio

import pytest

from cortex import config, identity
from cortex.agents.quotes import QuoteCheck, FilteredAmount, comparison
from cortex.tools.file_tools import read, write


SOURCES = {
    "offers.csv": "供应商,月费元,自报小时\n东,20.20,2\n西,24,4\n南,19,1\n",
    "sla.txt": "交付不超过4小时。独立复测为准。东复核4小时，西复核3小时，南复核5小时。",
    "cost.md": "按6个月收取月费。一次性安装费：南0元，西10元，东35元。",
}
QUERY = "根据 offers.csv、sla.txt、cost.md 的独立复核时效和一次性费用选6个月总价最低的供应商。"
SAVE = "把比价结论保存为 choice.md。"


@pytest.fixture
def workspace(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "ws")
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "artifacts.db")
    monkeypatch.setattr(identity, "workspace_id", lambda: "tester")
    root = config.WORKSPACE_BASE / "tester"
    root.mkdir(parents=True)
    for name, body in SOURCES.items():
        (root / name).write_text(body)
    return root


def test_independent_measurements_and_price_order():
    result = comparison(SOURCES, 6)
    assert result.startswith("入选 西")
    assert "154 元" in result and "156.20 元" in result and "2.20 元" in result
    assert "南复测 5 小时，超过时效门槛，淘汰" in result
    cheaper = {**SOURCES, "cost.md": SOURCES["cost.md"].replace("35元", "30元")}
    assert comparison(cheaper, 6).startswith("入选 东")


@pytest.mark.parametrize(("name", "old", "new"), [
    ("cost.md", "35元", "32.80元"),  # equal totals
    ("cost.md", "6个月", "8个月"),
    ("cost.md", "东35元", "东35元，东36元"),
    ("cost.md", "东35元", "东35元。另收税费"),
    ("offers.csv", "东,20.20", "东,NaN"),
    ("offers.csv", "南,19", "西,19"),
    ("sla.txt", "南复核5小时", "南未复核"),
    ("sla.txt", "4小时。", "4小时，例外另议。"),
])
def test_ambiguous_prices_are_not_certified(name, old, new):
    assert comparison({**SOURCES, name: SOURCES[name].replace(old, new)}, 6) is None


def test_other_requests_are_not_replaced():
    assert not QuoteCheck.parse("逐字把结论保存为 copy.md", QUERY)
    assert not QuoteCheck.parse("把比价结论保存为 cost.md", QUERY)
    assert not QuoteCheck.parse(QUERY + "输出 JSON")
    assert not QuoteCheck.parse(QUERY + "再计算折扣")


def test_stale_source_blocks_cross_turn_report(workspace):
    check = QuoteCheck.parse(SAVE, QUERY)
    reader, writer = check.bind([read, write])
    async def exercise():
        for path in SOURCES:
            await reader.ainvoke({"path": path})
        assert check.current()
        with pytest.raises(ValueError):
            await writer.ainvoke({"path": "cost.md", "content": "覆盖"})
        (workspace / "cost.md").write_text(SOURCES["cost.md"].replace("35元", "30元"))
        with pytest.raises(ValueError):
            await writer.ainvoke({"path": "choice.md", "content": "旧决策"})
        assert not (workspace / "choice.md").exists()
        await reader.ainvoke({"path": "cost.md"})
        await writer.ainvoke({"path": "choice.md", "content": "入选 西，错误报价"})
        assert check.saved == (workspace / "choice.md").read_text()
        assert check.saved.startswith("入选 东") and "错误报价" not in check.saved
    asyncio.run(exercise())


def test_csv_signed_values_roundtrip_and_invalidation(workspace):
    source = workspace / "lines.csv"
    source.write_text("status,amount\npaid,1.05\npaid,-0.85\nother,200\n")
    check = FilteredAmount.parse("把上轮总额写入 result.txt，只写数字", "读取 lines.csv，按 paid 状态合计金额，只报总额")
    reader, writer = check.bind([read, write])
    async def exercise():
        await reader.ainvoke({"path": "lines.csv", "limit": 1})
        assert not check.verified
        await reader.ainvoke({"path": "lines.csv"})
        assert check.verified == "0.20"
        await writer.ainvoke({"path": "result.txt", "content": "200.20"})
        assert (workspace / "result.txt").read_text() == "0.20"
        source.write_text("status,amount,amount\npaid,1,2")
        assert not check.current()
        await reader.ainvoke({"path": "lines.csv"})
        assert not check.verified
    asyncio.run(exercise())


def test_output_alias_cannot_overwrite_pricing_evidence(workspace):
    (workspace / "choice.md").symlink_to(workspace / "cost.md")
    check = QuoteCheck.parse(SAVE, QUERY)
    reader, writer = check.bind([read, write])

    async def exercise():
        for name in SOURCES:
            await reader.ainvoke({"path": name})
        assert check.verified and not check.current()
        with pytest.raises(ValueError):
            await writer.ainvoke({"path": "choice.md", "content": "错误结论"})
        assert (workspace / "cost.md").read_text() == SOURCES["cost.md"]

    asyncio.run(exercise())
