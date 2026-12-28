import asyncio
from unittest.mock import AsyncMock, Mock

import pytest

from cortex import config, files, identity
from cortex.tools import file_tools, web
from cortex.tools.reuse import ReadCache, reuse


def test_read_cache_respects_versions_pages_and_run_boundaries(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    load = Mock(wraps=files.read_text_file)
    monkeypatch.setattr(files, "read_text_file", load)

    async def exercise():
        args = {"path": "data", "limit": 1}
        read = file_tools.read.ainvoke
        cache = ReadCache()
        with cache.activate():
            with pytest.raises(FileNotFoundError):
                await read(args)
            await file_tools.write.ainvoke({"path": "data", "content": "old\nnext"})
            assert "old" in (await read(args))["content"]
            assert "old" in (await read(args))["content"]
            assert load.call_count == 1
            assert "next" in (await read({**args, "offset": 2}))["content"]
            await file_tools.edit.ainvoke({"path": "data", "old_string": "old", "new_string": "new"})
            assert "new" in (await read(args))["content"]
            assert cache.hits == 1 and load.call_count == 3
        with ReadCache().activate():
            await read(args)
        await read(args)
        assert load.call_count == 5

    asyncio.run(exercise())


def test_inflight_only_and_retry():
    async def exercise():
        work = AsyncMock(side_effect=[RuntimeError("retry"), {"ok": True}, {"ok": True}])
        cache = ReadCache()
        with cache.activate():
            with pytest.raises(RuntimeError):
                await reuse(("glob", "*"), work)
            await asyncio.gather(*(reuse(("glob", "*"), work) for _ in range(3)))
            assert work.await_count == 2 and cache.hits == 2
            await reuse(("glob", "*"), work)
            assert work.await_count == 3 and not cache.pending and not cache.results

    asyncio.run(exercise())


def test_web_cache_skips_offline_failed_and_cross_project_results(monkeypatch):
    live = [{"source": "web", "title": "hit"}]
    search = AsyncMock(side_effect=[[], [{"source": "offline"}], live, live, live])
    monkeypatch.setattr(web, "search_web", search)
    fetch = AsyncMock(side_effect=[{"ok": False}, {"ok": True, "content": "result"}])
    monkeypatch.setattr(web, "_fetch_page", fetch)

    async def exercise():
        with ReadCache().activate():
            for _ in range(4):
                await web.webSearch.ainvoke({"query": "q"})
            assert search.await_count == 3
            await web.webSearch.ainvoke({"query": "q", "maxResults": 8})
            identity.set_project({"id": "other"})
            await web.webSearch.ainvoke({"query": "q"})
            assert search.await_count == 5
            for _ in range(3):
                await web.fetchWeb.ainvoke({"url": "https://example.org"})
            assert fetch.await_count == 2

    asyncio.run(exercise())


def test_reuse_expiry_and_bounded_storage(monkeypatch):
    from types import SimpleNamespace

    now = [0]
    monkeypatch.setattr("cortex.tools.reuse.time", SimpleNamespace(monotonic=lambda: now[0]))
    work = AsyncMock(return_value={"ok": True, "content": "page"})

    async def exercise():
        cache = ReadCache()
        with cache.activate():
            for t in (0, 29, 30):
                now[0] = t
                await reuse(("fetchWeb", "page"), work, ttl=30)
            assert work.await_count == 2 and cache.hits == 1
            for i in range(30):
                await reuse(("fetchWeb", str(i)), work, ttl=30)
            assert len(cache.results) == 16

    asyncio.run(exercise())


def test_shared_domain_and_web_search_keep_one_live_lookup(monkeypatch):
    import importlib
    domain = importlib.import_module("cortex.tools.domain_search")
    search = AsyncMock(return_value=[{"title": "result", "url": "https://example.org", "source": "web"}])
    monkeypatch.setattr(domain, "search_web", search)
    monkeypatch.setattr(web, "search_web", search)

    async def exercise():
        with ReadCache().activate():
            await web.webSearch.ainvoke({"query": "topic", "maxResults": 6})
            await domain._search_one("topic")
            assert search.await_count == 1
            await domain._search_one("new topic")
            assert search.await_count == 2

    asyncio.run(exercise())


def test_concurrent_project_queries_coalesce_but_do_not_cache_stale_hits(monkeypatch):
    from cortex import knowledge
    from cortex.tools import project_search

    search = Mock(return_value={"hits": [], "degraded": False})
    monkeypatch.setattr(knowledge, "search", search)
    monkeypatch.setattr(identity, "project", lambda: {"id": "one"})
    monkeypatch.setattr(identity, "workspace_id", lambda: "one")

    async def exercise():
        with ReadCache().activate():
            await asyncio.gather(*(project_search.ainvoke({"query": "policy"}) for _ in range(3)))
            assert search.call_count == 1
            await project_search.ainvoke({"query": "policy"})
            assert search.call_count == 2

    asyncio.run(exercise())
