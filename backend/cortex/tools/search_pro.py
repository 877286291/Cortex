"""Direct Zhipu Search-Pro calls. Page reads remain separate fetchWeb calls."""
from __future__ import annotations

from typing import Annotated

import httpx
from langchain_core.tools import tool
from pydantic import StringConstraints

from .. import config
from .public_url import safe_url
from .reuse import reuse, web_allowed

_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/web_search"


async def _search(query: str) -> list[dict] | dict:
    try:
        async with httpx.AsyncClient(timeout=12) as client:
            response = await client.post(
                _ENDPOINT,
                headers={"Authorization": f"Bearer {config.ZHIPU_API_KEY}"},
                json={"search_engine": "search_pro", "search_query": query,
                      "search_intent": False, "count": 8, "content_size": "medium"},
            )
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        return {"ok": False, "error": f"Search-Pro HTTP {exc.response.status_code}"}
    except (httpx.HTTPError, ValueError):
        return {"ok": False, "error": "Search-Pro 暂时不可用"}
    if not isinstance(payload, dict) or payload.get("error") or not isinstance(payload.get("search_result"), list):
        return {"ok": False, "error": "Search-Pro 未返回有效结果"}
    hits = []
    for item in payload["search_result"]:
        if not isinstance(item, dict) or not safe_url(item.get("link")):
            continue
        hits.append({"url": item["link"], "source": "web", "provider": "search_pro",
                     "title": str(item.get("title") or "")[:240],
                     "snippet": str(item.get("content") or "")[:1500],
                     "date": str(item.get("publish_date") or "")[:32]})
    return hits


@tool
async def webSearch(query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=70)]) -> list[dict] | dict:
    """Search the public web with GLM Search-Pro. Use one short public query. Cite returned URLs."""
    if not config.ZHIPU_API_KEY or not web_allowed(None):
        return {"ok": False, "error": "本轮无法使用联网搜索"}
    return await reuse(("webSearch", "search_pro", query), lambda: _search(query), ttl=30)
