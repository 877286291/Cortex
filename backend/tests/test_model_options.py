from contextvars import Context

import pytest
from langchain_core.messages import HumanMessage
from langgraph.prebuilt import create_react_agent

from cortex import llm


def echo(text: str) -> str:
    """Return the given text."""
    return text


@pytest.mark.parametrize("enable,effort", [(True, "xhigh"), (False, None), (True, "low"), (None, None)])
def test_agent_request_options(enable, effort, monkeypatch):
    captured = {}

    def capture(self, messages, **kwargs):
        captured.update(self._get_request_payload(messages, **kwargs))
        raise StopRequest

    class StopRequest(Exception):
        pass

    def run():
        llm.set_run_thinking(enable, effort)
        agent = create_react_agent(llm.main_model(), [echo])
        with pytest.raises(StopRequest):
            agent.invoke({"messages": [HumanMessage(content="hello")]})

    monkeypatch.setattr(llm.ChatOpenAI, "_generate", capture)
    Context().run(run)
    assert captured["tools"]
    assert captured.get("reasoning_effort") == effort
    assert (captured.get("extra_body") or {}).get("chat_template_kwargs", {}).get("enable_thinking") is enable


def test_models_list_matches_deployment(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from cortex import agui_bridge

    monkeypatch.setattr(agui_bridge, "resolve_identity", AsyncMock(return_value=("u", "user", True)))
    monkeypatch.setattr(agui_bridge.config, "MODEL_CHOICES", ("custom", "second"))
    assert asyncio.run(agui_bridge.models_list(None)) == {"models": ("custom", "second")}


@pytest.mark.parametrize("text,chars,expected", [
    ("列出工作区文件", 0, (False, None)),
    ("更新 TODO 清单", 0, (False, None)),
    ("读取文件后计算总金额", 0, (True, "low")),
    ("请帮我解决这个问题", 0, (True, "low")),
    ("请分析两种架构的风险，只输出结论", 0, (True, "medium")),
    ("刚才那份发票的金额是多少？只回复数字", 0, (True, "medium")),
    ("改写成不超过 10 字的标题", 0, (True, "medium")),
    ("只回答最终结论", 0, (True, "low")),
    ("读取文件", 10000, (True, "medium")),
    ("/summarize @file", 0, (True, "medium")),
])
def test_auto_thinking_preserves_explicit_settings(text, chars, expected):
    from cortex.agents.thinking import resolve_thinking

    assert resolve_thinking(True, "auto", text, context_chars=chars) == expected
    for enable, effort in [(False, None), (True, "medium"), (True, "low"), (True, "xhigh"), (None, None)]:
        assert resolve_thinking(enable, effort, text, context_chars=chars) == (enable, effort)
    assert resolve_thinking(False, "auto", text) == (False, None)
