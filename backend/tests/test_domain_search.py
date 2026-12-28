import asyncio
import importlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from cortex import config

research = importlib.import_module("cortex.tools.domain_search")


@pytest.fixture
def fetch(monkeypatch):
    invoke = AsyncMock(return_value={"ok": True, "content": "Verified page content"})
    monkeypatch.setattr(research, "fetchWeb", SimpleNamespace(ainvoke=invoke))
    return invoke


def _hit(domain, source="web"):
    return {"url": f"https://{domain}/", "title": domain, "snippet": domain, "source": source}


def test_distinct_searches_overlap_and_keep_input_order(monkeypatch, fetch):
    started = []

    async def scenario():
        release = asyncio.Event()

        async def search(query, limit):
            started.append(query)
            if query == "one":
                await release.wait()
            if query == "two":
                raise TimeoutError
            if query == "five":
                release.set()
            return [_hit(query + ".test"), _hit("www.one.test")]

        monkeypatch.setattr(research, "search_web", search)
        return await research.domain_search.ainvoke({
            "topic": "test",
            "sub_queries": [" ", " one ", "one", "two", "three", "four", "five", "six"],
        })

    out = asyncio.run(asyncio.wait_for(scenario(), timeout=2))
    assert started == out["queries"] == ["one", "two", "three", "four", "five"]
    assert [s["domain"] for s in out["sources"]] == ["one.test", "three.test", "four.test", "five.test"]
    assert out["usefulSources"] == out["distinctDomains"] == fetch.await_count == 4


@pytest.mark.parametrize(("topic", "queries"), [(" test ", ["test"]), (" ", [])])
def test_empty_queries_fall_back_to_nonempty_topic_only(monkeypatch, fetch, topic, queries):
    search = AsyncMock(return_value=[])
    monkeypatch.setattr(research, "search_web", search)
    out = asyncio.run(research.domain_search.ainvoke({"topic": topic, "sub_queries": [" ", ""]}))
    assert out["queries"] == queries
    assert [call.args[0] for call in search.await_args_list] == queries
    assert out["sources"] == []
    fetch.assert_not_awaited()


def test_offline_results_are_not_fetched_or_counted_as_live(monkeypatch, fetch):
    monkeypatch.setattr(config, "WEB_SEARCH_OFFLINE", True)
    out = asyncio.run(research.domain_search.ainvoke({"topic": "ollama"}))
    assert out["sources"] and out["usefulSources"] == 0
    for source in out["sources"]:
        assert source["source"] == "offline" and source["snippet"]
        assert not source["fetched"] and not source["evidence"]
    assert "offline" in out["note"].lower()
    fetch.assert_not_awaited()


def test_live_hits_take_priority_over_offline_fallback(monkeypatch, fetch):
    search = AsyncMock(side_effect=[[_hit("a.test", "offline"), _hit("b.test", "offline")],
                                    [_hit("b.test")]])
    monkeypatch.setattr(research, "search_web", search)
    out = asyncio.run(research.domain_search.ainvoke({
        "topic": "test", "sub_queries": ["first", "second"], "max_sources": 1,
    }))
    assert [s["domain"] for s in out["sources"]] == ["b.test"]
    assert out["sources"][0]["fetched"]
    assert fetch.await_count == 1


def test_invalid_query_type_is_rejected_before_search(monkeypatch, fetch):
    search = AsyncMock(return_value=[])
    monkeypatch.setattr(research, "search_web", search)
    with pytest.raises(ValidationError):
        asyncio.run(research.domain_search.ainvoke({"topic": "test", "sub_queries": [{}]}))
    search.assert_not_awaited()
