"""Read a single public URL for the coordinator or a workspace task."""
from __future__ import annotations

import html
import re
from urllib.parse import urljoin

import httpx
from langchain_core.tools import tool

from .public_url import public_fetch_request, safe_url
from .reuse import reuse, web_allowed

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

MAX_TEXT = 12_000
MAX_DOWNLOAD = 3 * 1024 * 1024
TIMEOUT_MS = 15_000


def _strip_tags(s: str) -> str:
    s = re.sub(r"<[^>]*>", "", s)
    s = html.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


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


def _page_links(raw, base):
    """Preserve links from the visible article without making more requests."""
    article = re.search(r"<main\b[^>]*>(.*?)</main>", raw, re.I | re.S)
    body = article[1] if article else raw
    body = re.sub(r"<(script|style|nav|footer)\b[^>]*>.*?</\1>|<!--.*?-->", "", body, flags=re.I | re.S)
    links = {}
    for m in re.finditer(r"""<a\s[^>]{0,1500}?\bhref=["']([^"']{1,800})["'][^>]*>(.{1,600}?)</a>""", body, re.I | re.S):
        title = _strip_tags(m[2])
        if not title or m[1].startswith("#"):
            continue
        try:
            url = urljoin(base, html.unescape(m[1]))
        except ValueError:
            continue
        if url != base and safe_url(url):
            links[url] = title[:100]
        if len(links) >= 24:
            break
    return links


def _looks_like_html(raw: str) -> bool:
    head = raw[:500].lower()
    return any(t in head for t in ("<html", "<!doctype", "<body"))


def _decode_page(data: bytes, content_type: str) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        head = data[:2048].decode("ascii", "ignore")
        match = re.search(r"""charset\s*=\s*["']?([\w.-]+)""", content_type, re.I)
        if not match:
            match = re.search(r"""<meta\b[^>]*?charset\s*=\s*["']?([\w.-]+)""", head, re.I)
        charset = match[1].lower() if match else ""
        if charset in {"gbk", "gb2312", "gb18030"}:
            charset = "gb18030"
        if charset not in {"gb18030", "big5", "windows-1252", "iso-8859-1", "shift_jis"}:
            charset = "utf-8"
        return data.decode(charset, "replace")


def _blocked_page(text: str) -> bool:
    # Only match challenge headings on short pages, not mentions in articles.
    if len(text) > 2500:
        return False
    return bool(re.match(
        r"^(?:challenge validation$|正在检查您的浏览器\s*[-–]\s*recaptcha|正在确认你是不是机器人[！!]|"
        r"checking your browser (?:before|while)|just a moment\.{3}.*?(?:verify|javascript|cookies)|"
        r"access denied\s+(?:request blocked|you don't have permission)|verify you are human[.!]?$)",
        text.strip(), re.I | re.S))


@tool
async def fetchWeb(url: str, maxChars: int = MAX_TEXT) -> dict:
    """Read visible text from a public HTTP(S) URL.
    Use known URLs or returned linkLabels, never guess paths. Check ok and note. Max 12000 characters.
    """
    if not web_allowed(url):
        return {"url": url, "ok": False, "content": "", "note": "Outside the requested URLs."}
    cap = max(1, min(maxChars, MAX_TEXT))
    return await reuse(("fetchWeb", url, cap), lambda: _fetch_page(url, cap), ttl=30)


async def _fetch_page(url: str, cap: int) -> dict:
    if not safe_url(url):
        return {"url": url, "finalUrl": url, "ok": False, "content": "",
                "note": "Only public HTTP(S) pages are supported."}
    final_url = url
    try:
        async with httpx.AsyncClient(
            headers={"user-agent": UA, "accept": "text/plain, text/html;q=0.9, */*;q=0.8",
                     "accept-language": "zh-CN,zh;q=0.9,en;q=0.8"},
            event_hooks={"request": [public_fetch_request]},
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
            data = b"".join(chunks)[:MAX_DOWNLOAD]
            if b"\x00" in data[:512] or data.startswith(b"%PDF-"):
                return {"url": url, "finalUrl": final_url, "ok": False, "content": "",
                        "note": "Expected a text page, received binary data."}
            raw = _decode_page(data, ct)
    except Exception as exc:
        return {"url": url, "finalUrl": final_url, "ok": False, "content": "",
                "note": f"fetch failed: {exc}"}
    is_html = _looks_like_html(raw) or "html" in ct.lower()
    text = _html_to_text(raw) if is_html else raw
    if not text.strip() or (is_html and _blocked_page(text)):
        return {"url": url, "finalUrl": final_url, "ok": False, "content": "",
                "note": "No visible text or verification challenge."}
    out = {"url": url, "finalUrl": final_url, "ok": True, "content": text[:cap]}
    if is_html:
        out["linkLabels"] = _page_links(raw, final_url)
    if len(text) > cap:
        out["note"] = f"content truncated to {cap} chars"
    return out
