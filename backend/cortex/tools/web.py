"""Web search + page fetch tools (mirrors web-search.ts / web-fetch.ts)."""
from __future__ import annotations

import html
import re
from urllib.parse import quote, urlparse

import httpx
from langchain_core.tools import tool

from .. import config

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

KNOWLEDGE_BASE = [
    {"title": "What is Ollama?", "url": "https://ollama.com",
     "keywords": ["ollama", "local", "llm", "model", "run", "offline"],
     "snippet": "Ollama is an open-source tool for running large language models locally on your own machine, with no API key or external network required."},
    {"title": "What is Mastra?", "url": "https://mastra.ai",
     "keywords": ["mastra", "agent", "typescript", "framework", "workflow", "ai"],
     "snippet": "Mastra is a TypeScript framework for building production AI agents, workflows, and tool-calling systems with first-class observability and memory."},
    {"title": "What is CopilotKit?", "url": "https://copilotkit.ai",
     "keywords": ["copilotkit", "ui", "react", "agentic", "frontend", "ag-ui"],
     "snippet": "CopilotKit provides React components and hooks for building agentic user interfaces. It talks to backend agents over the open AG-UI protocol."},
    {"title": "What is the AG-UI protocol?", "url": "https://github.com/ag-ui-protocol",
     "keywords": ["ag-ui", "protocol", "agent", "frontend", "event", "stream", "copilotkit"],
     "snippet": "AG-UI is an open protocol that standardizing how frontend UIs and AI agents exchange events (messages, tool calls, state) over a stream."},
    {"title": "What are function / tool calling?", "url": "https://platform.openai.com/docs/guides/function-calling",
     "keywords": ["tool", "calling", "function", "agent", "zod", "schema", "rag"],
     "snippet": "Tool calling lets an LLM invoke typed functions (defined with schemas) to fetch data or act on the world, then reason over the results."},
]


def _normalize(text: str) -> str:
    return re.sub(r"[^a-z0-9 ]", " ", text.lower()).strip()


def _score(query: str, entry: dict) -> int:
    haystack = _normalize(f"{entry['title']} {entry['snippet']} {' '.join(entry['keywords'])}")
    total = 0
    for tok in _normalize(query).split():
        if tok in haystack:
            total += 2
        elif len(tok) > 3 and any(h.startswith(tok[:4]) for h in haystack.split()):
            total += 1
    return total


def _strip_tags(s: str) -> str:
    s = re.sub(r"<[^>]*>", "", s)
    s = html.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


async def _fetch_engine(client, build_url, parse, query, limit):
    res = await client.get(build_url(query))
    if res.status_code >= 400:
        raise RuntimeError(f"http {res.status_code}")
    return parse(res.text)[:limit]


def _parse360(page: str):
    out = []
    for m in re.finditer(r'<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', page):
        title = _strip_tags(m.group(2))
        url = html.unescape(m.group(1))
        if not title or not url or url.startswith("javascript"):
            continue
        tail = page[m.end():m.end() + 1200]
        sm = re.search(r'data-result-summary[^>]*>([\s\S]*?)</span>', tail)
        out.append({"title": title, "url": url, "snippet": _strip_tags(sm.group(1)) if sm else ""})
    return out


def _parse_sogou(page: str):
    out = []
    for m in re.finditer(r'<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', page):
        title = _strip_tags(m.group(2))
        url = html.unescape(m.group(1))
        if title and url and not url.startswith("javascript"):
            sm = re.search(r"<p[^>]*>([\s\S]*?)</p>", m.group(0))
            out.append({"title": title, "url": url, "snippet": _strip_tags(sm.group(1)) if sm else ""})
    return out


async def _live_search(query: str, limit: int):
    engines = [
        lambda c: _fetch_engine(c, lambda q: f"https://www.so.com/s?q={quote(q)}", _parse360, query, limit),
        lambda c: _fetch_engine(c, lambda q: f"https://sogou.com/web?query={quote(q)}", _parse_sogou, query, limit),
    ]
    last_err = None
    async with httpx.AsyncClient(headers={"user-agent": UA, "accept": "text/html"},
                                 timeout=10, follow_redirects=True) as client:
        for eng in engines:
            try:
                r = await eng(client)
                if r:
                    return r
            except Exception as e:
                last_err = e
    raise last_err or RuntimeError("no live engine returned results")


def _offline_search(query: str, max_results: int):
    scored = [(e, _score(query, e)) for e in KNOWLEDGE_BASE]
    scored = [(e, s) for e, s in scored if s > 0]
    scored.sort(key=lambda x: -x[1])
    return [{"title": e["title"], "url": e["url"], "snippet": e["snippet"], "relevance": s}
            for e, s in scored[:max_results]]


async def search_web(query: str, max_results: int = 3) -> list[dict]:
    if not config.WEB_SEARCH_OFFLINE:
        try:
            return [{**r, "source": "web"} for r in await _live_search(query, max_results)]
        except Exception as e:
            print(f"[webSearch] live search failed, falling back to offline KB: {e}")
    return [{**r, "source": "offline"} for r in _offline_search(query, max_results)]


@tool
async def webSearch(query: str, maxResults: int = 3) -> list[dict]:
    """Search the live web for current information (news, weather, prices, definitions, recent events).
    Returns up to N results with title and url (snippet when available). If results are
    empty or irrelevant, rephrase the query or answer from knowledge and say so.

    Args:
        query: The search query.
        maxResults: Maximum number of results to return (default 3, max 8).
    """
    return await search_web(query, min(max(1, maxResults), 8))


MAX_TEXT = 12_000
MAX_DOWNLOAD = 3 * 1024 * 1024
TIMEOUT_MS = 15_000


def _html_to_text(html_str: str) -> str:
    h = html_str
    h = re.sub(r"<script[\s\S]*?</script>", " ", h, flags=re.I)
    h = re.sub(r"<style[\s\S]*?</style>", " ", h, flags=re.I)
    h = re.sub(r"<!--[\s\S]*?-->", " ", h)
    h = re.sub(r"</(p|div|li|tr|h[1-6]|section|article|br)>", "\n", h, flags=re.I)
    h = re.sub(r"<[^>]*>", " ", h)
    h = html.unescape(h)
    lines = [re.sub(r"\s+", " ", l).strip() for l in h.split("\n")]
    return "\n".join(l for l in lines if l)


def _looks_like_html(raw: str) -> bool:
    head = raw[:500].lower()
    return any(t in head for t in ("<html", "<!doctype", "<body"))


def _is_useful(raw: str) -> bool:
    if len(raw) < 200:
        return False
    return len(re.findall(r"[a-zA-Z\u4e00-\u9fff]", raw)) > 40


@tool
async def fetchWeb(url: str, maxChars: int = MAX_TEXT) -> dict:
    """Fetch a web page by URL and return its visible text content (tags stripped, truncated).
    Use AFTER webSearch to read the full content of a specific result (e.g. a weather page,
    an article, a product spec) when the search snippet alone is too short to answer
    precisely. Returns a short summary-style text plus a flag if the page was unreachable.

    Args:
        url: Absolute http(s) URL to fetch.
        maxChars: Max characters of text to return (default 12000, max 30000).
    """
    cap = min(maxChars, MAX_TEXT)
    # Only http(s): a model-supplied "file://" or "http://user:pass@host" must
    # never reach the client.
    if urlparse(url).scheme not in ("http", "https"):
        return {"url": url, "finalUrl": url, "ok": False,
                "note": "只支持 http/https 链接", "content": ""}
    referer = url
    try:
        referer = f"https://{urlparse(url).host}/"
    except Exception:
        pass
    final_url = url
    try:
        async with httpx.AsyncClient(
            headers={"user-agent": UA,
                     "accept": "text/plain, text/html;q=0.9, */*;q=0.8",
                     "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", "referer": referer},
            timeout=TIMEOUT_MS / 1000, follow_redirects=True) as client:
            # STREAMED, not `await client.get()`: the plain call buffers the
            # whole body in memory BEFORE MAX_DOWNLOAD is applied, so one
            # hostile/misconfigured server answering with a multi-GB body takes
            # the backend down. Reading chunk-by-chunk stops at the cap.
            chunks: list[bytes] = []
            total = 0
            async with client.stream("GET", url) as res:
                final_url = str(res.url) or url
                if res.status_code >= 400:
                    return {"url": url, "finalUrl": final_url, "ok": False,
                            "note": f"HTTP {res.status_code}", "content": ""}
                ct = res.headers.get("content-type", "")
                async for chunk in res.aiter_bytes():
                    chunks.append(chunk)
                    total += len(chunk)
                    if total >= MAX_DOWNLOAD:
                        break
            raw = b"".join(chunks)[:MAX_DOWNLOAD].decode("utf8", "replace")
    except Exception as e:
        return {"url": url, "finalUrl": final_url, "ok": False,
                "note": f"fetch failed: {e}", "content": ""}
    if not _is_useful(raw):
        return {"url": url, "finalUrl": final_url, "ok": False,
                "note": "page unreachable or blocked (too small / no readable text)",
                "content": raw[:300]}
    text = _html_to_text(raw) if (_looks_like_html(raw) or "html" in ct) else raw
    truncated = len(text) > cap
    out = {"url": url, "finalUrl": final_url, "ok": True, "content": text[:cap]}
    if truncated:
        out["note"] = f"content truncated to {cap} chars"
    return out
