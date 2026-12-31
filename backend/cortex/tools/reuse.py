"""Coalesce identical read-only work within a single agent run."""
from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from copy import deepcopy
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Awaitable, Callable

from .. import identity


_pages = OrderedDict()


class ReadCache:
    def __init__(self, thread_id=None):
        self.thread_id = thread_id
        self.web_urls: frozenset[str] | None = None
        self.cross_turn_hits = 0
        self.hits = 0
        self.pending: dict[tuple, asyncio.Task] = {}
        self.results: dict[tuple, tuple[float, dict | list]] = {}

    @contextmanager
    def activate(self):
        token = _current.set(self)
        try:
            yield
        finally:
            _current.reset(token)


_current: ContextVar[ReadCache | None] = ContextVar("read_cache", default=None)


async def reuse(key: tuple, fetch: Callable[[], Awaitable], *, ttl: float = 0):
    """By default share only in-flight work. Keep tool call IDs outside the cache."""
    cache = _current.get()
    if cache is None:
        return await fetch()
    key = (identity.workspace_id(), *key)
    page = None
    if cache.thread_id and ttl and len(key) == 6 and key[1] == "read" and key[0]:
        page = (cache.thread_id, key)
        now = time.monotonic()
        while _pages and next(iter(_pages.values()))[0] <= now:
            _pages.popitem(last=False)
    if key in cache.results:
        expires, result = cache.results[key]
        if time.monotonic() < expires:
            cache.hits += 1
            return result
        del cache.results[key]
    if page in _pages:
        expires, saved = _pages[page]
        if time.monotonic() < expires:
            cache.hits += 1
            cache.cross_turn_hits += 1
            result = deepcopy(saved)
            cache.results[key] = expires, result
            return result
    if key in cache.pending:
        cache.hits += 1
        return await asyncio.shield(cache.pending[key])

    task = cache.pending[key] = asyncio.create_task(fetch())
    try:
        result = await task
        if ttl and result and _successful(result):
            if len(cache.results) >= 16:
                del cache.results[next(iter(cache.results))]
            cache.results[key] = time.monotonic() + ttl, result
            if page and len(result["content"]) <= 32768:
                _pages.pop(page, None)
                _pages[page] = time.monotonic() + min(ttl, 60), deepcopy(result)
                if len(_pages) > 128:
                    _pages.popitem(last=False)
        return result
    finally:
        del cache.pending[key]


def _successful(result: dict | list) -> bool:
    if isinstance(result, list):
        return bool(result)
    return result.get("ok", True) and not result.get("error") and bool(result.get("content"))


def previous_pages(thread_id, previous, request, *, dependent=False):
    """Revalidate small, complete, explicitly named sources for a dependent follow-up."""
    import re
    from .. import files

    uid = identity.workspace_id()
    if not uid or not thread_id or not previous or (not dependent and not re.search(
            r"整理成|根据(?:上述|上面|刚才)|按刚才|沿用|再打开|基于(?:上述|刚才)|summarize the above", request, re.I)):
        return {}
    if re.search(r"更新|重新|重读|最新|补录|现状|变更|换个话题|不要使用|忽略|refresh|re-?read", request, re.I):
        return {}
    pages = {}
    for (thread, key), (expires, data) in reversed(list(_pages.items())):
        owner, name, path, offset, limit, version = key
        if (thread != thread_id or owner != uid or name != "read" or offset != 1
                or path in pages or time.monotonic() >= expires or data.get("truncated")
                or data.get("notice") or len(data["content"]) > 1200 or not path
                or not re.search(r"(?<![A-Za-z0-9_./-])" + re.escape(path) + r"(?![A-Za-z0-9_./-])", previous)):
            continue
        try:
            stat = files.resolve_in_workspace(uid, path).stat()
        except (ValueError, OSError):
            continue
        if version == (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns):
            pages[path] = data["content"]
            if len(pages) == 4:
                break
    return pages


def previous_output(uid, outputs, request, *, delivery=False):
    """Reuse just one last-turn artifact when the workspace still matches its bytes."""
    import re
    from .. import artifacts, files

    if not uid or not outputs or re.search(
            r"现状|最新|重读|重新|变更|补录|核实|验证|检查|核对|refresh|re-?read|verify", request, re.I):
        return {}
    named = [path for path in outputs if re.search(
        r"(?<![A-Za-z0-9_./-])" + re.escape(path) + r"(?![A-Za-z0-9_./-])", request)]
    if not named and delivery and len(outputs) == 1 and re.search(r"这份|刚才|上述|that file", request, re.I):
        named = list(outputs)
    if len(named) != 1:
        return {}
    path = named[0]
    try:
        target = files.resolve_in_workspace(uid, path)
        if not target.is_file() or target.stat().st_size > 2048:
            return {}
        with target.open("rb") as handle:
            raw = handle.read(2049)
        if not raw or len(raw) > 2048 or b"\x00" in raw:
            return {}
        _, saved = artifacts.download(uid, outputs[path])
        if saved != raw:
            return {}
        if delivery:
            return {path: "已核对版本，可直接交付"}
        body = raw.decode("utf8")
        if len(body) <= 1000 and body.count("\n") < 50:
            return {path: files._page(path, body, len(raw), 1, 50, False)["content"]}
    except (OSError, ValueError, artifacts.ArchiveError):
        pass
    return {}


def web_allowed(url: str | None):
    """A keyword search (no URL) requires unrestricted web access."""
    cache = _current.get()
    return cache is None or cache.web_urls is None or url in cache.web_urls
