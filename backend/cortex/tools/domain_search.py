"""domain_search - systematic, multi-source external research (mirrors tools/domain-search.ts)."""
from __future__ import annotations

import asyncio
import re
from urllib.parse import urlparse

from langchain_core.tools import tool

from .web import search_web, fetchWeb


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
    kept = {s["line"] for s in scored if s["score"] > 0}[:max_lines]
    ordered = [l for l in lines if l in kept][:max_lines]
    return "\n".join(ordered) if ordered else "\n".join(lines[:4])


@tool
async def domain_search(topic: str, sub_queries: list | None = None, max_sources: int = 5) -> dict:
    """Run a systematic, multi-source external research pass on a topic. Runs several query
    angles, gathers results across DISTINCT sources, fetches each top page, and returns the
    evidence-relevant text per source with its URL. Use for deep research where a single
    webSearch snippet is not enough. Write the answer citing the source urls it returns.

    Args:
        topic: The research topic or question (full context).
        sub_queries: Explicit search angles (2-5 recommended). Omit to search the topic.
        max_sources: How many pages to fetch across sources (default 5, max 8).
    """
    queries = (sub_queries or [topic])[:5]
    max_sources = max(1, min(max_sources, 8))

    candidates, seen_url = [], set()
    for q in queries:
        try:
            res = await search_web(q, 6)
        except Exception:
            continue
        for r in res:
            if r["url"] in seen_url:
                continue
            seen_url.add(r["url"])
            candidates.append({"title": r["title"], "url": r["url"], "snippet": r.get("snippet", "")})
    if not candidates:
        return {"topic": topic, "queries": queries, "sources": [], "distinctDomains": 0,
                "usefulSources": 0, "note": "No usable results from any angle (network-limited or too narrow)."}

    by_domain = {}
    for c in candidates:
        d = _domain_of(c["url"])
        if d not in by_domain or len(c["snippet"]) > len(by_domain[d]["snippet"]):
            by_domain[d] = c
    deduped = list(by_domain.values())[:max_sources]
    tokens = _topic_tokens(topic, queries)

    async def fetch_one(c):
        evidence, fetched = "", False
        try:
            fr = await fetchWeb.ainvoke({"url": c["url"], "maxChars": 6000})
            if fr.get("ok") and (fr.get("content") or "").strip():
                fetched = True
                evidence = _extract_evidence(fr["content"], tokens)
        except Exception:
            pass
        return {"title": c["title"], "url": c["url"], "domain": _domain_of(c["url"]),
                "snippet": c["snippet"], "evidence": evidence if fetched else c["snippet"], "fetched": fetched}

    sources = await asyncio.gather(*(fetch_one(c) for c in deduped))
    distinct = len({s["domain"] for s in sources})
    useful = sum(1 for s in sources if s["fetched"] or s["snippet"])
    note = None
    if useful < 2:
        note = "Few usable sources; be cautious and note the limited sources."
    elif distinct < 2:
        note = "Sources concentrate on a few domains; cross-verify. Add sub_queries to widen."
    out = {"topic": topic, "queries": queries, "sources": list(sources),
           "distinctDomains": distinct, "usefulSources": useful}
    if note:
        out["note"] = note
    return out
