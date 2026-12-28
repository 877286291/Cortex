import asyncio

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from cortex import config
from cortex.agents import context_compression as compression


def test_compaction_keeps_current_instructions_and_only_summarizes_dialogue(monkeypatch):
    async def summarize(rows):
        return " ".join(row["content"] for row in rows)

    monkeypatch.setattr(compression, "run_summarizer", summarize)
    monkeypatch.setattr(config, "KEEP_MESSAGES", 2)
    monkeypatch.setattr(config, "COMPACT_AT", 1)
    conversation = [
        HumanMessage(content="first"), AIMessage(content="answer"),
        HumanMessage(content="second"), AIMessage(content="reply"),
        HumanMessage(content="third"),
    ]

    def compact(instructions):
        messages = [SystemMessage(content=instructions), *conversation]
        return asyncio.run(compression.compact_messages(messages, "project-context"))

    compact("old instructions")
    conversation.extend([AIMessage(content="done"), HumanMessage(content="more")])
    result = compact("new instructions")
    assert isinstance(result[0], SystemMessage)
    assert result[0].content.startswith("new instructions")
    assert "old instructions" not in result[0].content
    assert "first" in result[0].content
    assert result[1:] == conversation[-2:]

    # Regenerated dialogue can have exactly the same length as the cached prefix.
    conversation[1] = AIMessage(content="corrected")
    updated = compact("updated instructions")
    assert "corrected" in updated[0].content
    assert "answer" not in updated[0].content


def test_history_templates_round_trip_without_mixing_roles():
    rows = []
    for n in range(12):
        city = ["南京", "南京西", "杭州"][n % 3]
        for role in ("user", "assistant"):
            rows.append((role, f"第{n:03d}号出库记录，地点为{city}站。此批次先根据最新出库单清点，复核后再报送，确认数量为{n+12}件。"))
    codes = compression._template_delta(rows, 80)
    templates = {}
    for (role, original), code in zip(rows, codes):
        name = code.split("⟧")[0]
        if "\n" in code:
            definition, code = code.split("\n")
            templates[name] = role, definition.split("）", 1)[1]
        owner, text = templates[name]
        assert owner == role
        for value in code.split("⟧")[1].split("|"):
            text = text.replace("□", value, 1)
        assert text == original
    assert len(templates) == 2
    assert sum(map(len, codes)) < sum(len(text) for _, text in rows) * .6


def test_append_reuses_completed_block_and_edit_invalidates_only_changed_block(monkeypatch):
    monkeypatch.setattr(compression, "_packed", compression.OrderedDict())
    calls = []
    original = compression._template_delta

    def track(rows, offset):
        calls.append(offset)
        return original(rows, offset)

    monkeypatch.setattr(compression, "_template_delta", track)
    rows = [HumanMessage(content=f"第{i:03d}次出库登记，先根据最新的确认单逐条检查，复核记录保留在当前工作区内。") for i in range(180)]
    first = compression._reuse_prefix(rows[:100], "history", 20)
    assert calls == [0]
    second = compression._reuse_prefix(rows, "history", 20)
    assert calls == [0, 80]
    assert first[:80] == second[:80] and second[-20:] == rows[-20:]
    rows[18] = HumanMessage(content="上次出库作废")
    edited = compression._reuse_prefix(rows, "history", 20)
    assert calls == [0, 80, 0]
    assert edited[18] == rows[18]
    assert edited[80:] == second[80:]


def test_history_delta_skips_ambiguous_delimiters_and_tool_batches():
    for marker in ("|", "□", "⟦"):
        rows = [("user", f"第{i}次出库登记，先根据最新的确认单逐条检查，复核记录保留在当前工作区内。{marker}") for i in range(10)]
        assert compression._template_delta(rows) == [v for _, v in rows]
    block = [HumanMessage(content=text) for _, text in rows]
    block.append(AIMessage(content="", tool_calls=[dict(id="a", name="read", args={"path": "x"})]))
    assert compression._pack_block(block, "chat", 0) == block
