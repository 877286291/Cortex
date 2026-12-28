"""domain_search - systematic, multi-source external research (mirrors tools/domain-search.ts)."""
from __future__ import annotations

import asyncio
import re
from urllib.parse import urlparse

from langchain_core.tools import tool

from .web import search_web, fetchWeb
from .reuse import reuse


def _domain_of(url):
    try:
        return urlparse(url).hostname.replace("www.", "", 1)
    except Exception:
        return url


def _topic_tokens(topic, sub_queries):
    raw = f"{topic} {' '.join(sub_queries)}".lower()
    toks = [t.strip() for t in re.split(r"[^a-z0-9\u4e00-\u9fff]+", raw) if len(t.strip()) >= 2]
    seen, out = set(), []
    for t in toks:
        if t not in seen and len(out) < 24:
            seen.add(t)
            out.append(t)
    return out


def _extract_evidence(text, tokens, max_lines=12):
    lines = [l.strip() for l in text.split("\n") if len(l.strip()) >= 8]
    if not lines:
        return text[:600]
    scored = []
    for line in lines:
        low = line.lower()
        score = sum(1 for t in tokens if t in low)
        scored.append({"line": line, "score": score})
    scored.sort(key=lambda s: (-s["score"], len(s["line"])))
    kept = {s["line"] for s in scored if s["score"] > 0}
    ordered = [l for l in lines if l in kept][:max_lines]
    return "\n".join(ordered) if ordered else "\n".join(lines[:4])


async def _search_one(query: str) -> list[dict]:
    try:
        return await reuse(("webSearch", query, 6), lambda: search_web(query, 6), ttl=30)
    except Exception:
        return []


@tool
async def domain_search(topic: str, sub_queries: list[str] | None = None, max_sources: int = 5) -> dict:
    """Research a topic across distinct domains in parallel. Cite the returned URLs.
    Use webSearch for quick facts. Offline snippets are background only.

    Args:
        topic: The research topic or question (full context).
        sub_queries: Explicit search angles (2-5 recommended). Omit to search the topic.
        max_sources: How many pages to fetch across sources (default 5, max 8).
    """
    queries = []
    for query in sub_queries or []:
        query = query.strip()
        if query and query not in queries:
            queries.append(query)
        if len(queries) == 5:
            break
    if not queries and topic.strip():
        queries.append(topic.strip())
    max_sources = max(1, min(max_sources, 8))

    # gather preserves the query order even when later searches finish first.
    batches = await asyncio.gather(*(_search_one(q) for q in queries))
    by_domain, offline = {}, {}
    for batch in batches:
        for hit in batch:
            domain = _domain_of(hit["url"])
            group = offline if hit.get("source") == "offline" else by_domain
            if domain not in group or len(hit.get("snippet", "")) > len(group[domain].get("snippet", "")):
                group[domain] = hit
    # A fallback result must never displace a live hit or trigger a network fetch.
    for domain, hit in offline.items():
        by_domain.setdefault(domain, hit)
    if not by_domain:
        return {"topic": topic, "queries": queries, "sources": [], "distinctDomains": 0,
                "usefulSources": 0, "note": "No usable results from any angle (network-limited or too narrow)."}

    deduped = list(by_domain.values())[:max_sources]
    tokens = _topic_tokens(topic, queries)

    async def fetch_one(c):
        result = {"title": c["title"], "url": c["url"], "domain": _domain_of(c["url"]),
                  "source": c.get("source", "web"), "snippet": c.get("snippet", ""),
                  "evidence": "", "fetched": False}
        if result["source"] == "offline":
            return result
        result["evidence"] = result["snippet"]
        try:
            fr = await fetchWeb.ainvoke({"url": c["url"], "maxChars": 6000})
            if fr.get("ok") and (fr.get("content") or "").strip():
                result["evidence"] = _extract_evidence(fr["content"], tokens)
                result["fetched"] = True
        except Exception:
            pass
        return result

    sources = await asyncio.gather(*(fetch_one(c) for c in deduped))
    useful = sum(1 for s in sources if s["evidence"])
    out = {"topic": topic, "queries": queries, "sources": sources,
           "distinctDomains": len(sources), "usefulSources": useful}
    notes = []
    if any(s["source"] == "offline" for s in sources):
        notes.append("Offline snippets are background only and cannot verify current facts.")
    if useful < 2:
        notes.append("Few usable sources; be cautious and note the limited sources.")
    if notes:
        out["note"] = " ".join(notes)
    return out
