"""Bounded GitHub.com Issues reads. Never follow provider-supplied URLs."""
import asyncio
import datetime as dt
import json

import httpx


class SourceError(Exception):
    """Safe to show to the owner."""


async def page(client, repo, since, number):
    params = dict(state="all", sort="updated", direction="desc", since=since, per_page=100, page=number)
    async with client.stream("GET", f"https://api.github.com/repos/{repo}/issues", params=params) as response:
        if response.status_code == 429 or response.headers.get("x-ratelimit-remaining") == "0" and response.status_code == 403:
            raise SourceError("GitHub 请求次数已达上限，请稍后再试")
        if response.status_code in (401, 403, 404):
            raise SourceError("无法访问仓库，请检查仓库名与 Issues 读取权限，必要时重新连接")
        if response.status_code != 200:
            raise SourceError("GitHub 读取失败，请检查仓库地址或稍后再试")
        data = bytearray()
        async for part in response.aiter_bytes():
            data.extend(part)
            if len(data) > 12_000_000:
                raise SourceError("单页数据过大，无法生成可靠的汇总")
        rows = json.loads(data)
        if not isinstance(rows, list):
            raise ValueError
        return rows, "next" in response.links


async def fetch(repo, token, check):
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "Cortex-Issues"}
    if token:
        headers["Authorization"] = "Bearer " + token
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    since = (now - dt.timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    issues = {}
    url = f"https://github.com/{repo}/issues"
    try:
        async with httpx.AsyncClient(headers=headers, follow_redirects=False, timeout=12) as client:
            for number in range(1, 6):
                if check:
                    await check()
                rows, more = await page(client, repo, since, number)
                for row in rows:
                    if "pull_request" in row:
                        continue
                    num = int(row["number"])
                    issues.setdefault(num, dict(number=num, title=row["title"][:160], state=row["state"],
                        created=row["created_at"], updated=row["updated_at"], closed=row["closed_at"],
                        url=f"{url}/{num}"))
                if not more:
                    break
        if check:
            await check()
        values = list(issues.values())
        return dict(repository=repo, url=url, since=since, fetchedAt=dt.datetime.now(dt.timezone.utc).isoformat(),
                    updated=len(values), created=sum(v["created"] >= since for v in values),
                    closed=sum(bool(v["closed"] and v["closed"] >= since) for v in values),
                    openAmongUpdated=sum(v["state"] == "open" for v in values),
                    incomplete=more, issues=values[:50])
    except httpx.HTTPError:
        raise SourceError("无法连接 GitHub，请稍后重试") from None
    except (KeyError, TypeError, ValueError, RecursionError):
        raise SourceError("GitHub 返回的数据格式异常") from None


async def read(repo, token, check=None):
    try:
        return await asyncio.wait_for(fetch(repo, token, check), timeout=35)
    except asyncio.TimeoutError:
        raise SourceError("读取 GitHub 超时，请稍后重试") from None
