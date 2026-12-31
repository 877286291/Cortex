"""Public page parsing and character encodings, with no live network calls."""
import asyncio

import pytest

from cortex.tools import fetch

URL = "https://agency.example.org/bulletin"


@pytest.fixture(autouse=True)
def public_test_dns(monkeypatch):
    # HTTP uses MockTransport in this file. Resolve its fictitious sites locally too.
    async def resolve(loop, host, port, **kwargs):
        return [(2, 1, 6, "", ("93.184.216.34", port))]
    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", resolve)


@pytest.mark.parametrize("body,expected", [
    ("<script>const app = true;</script>", False),
    ("<title>Challenge Validation</title>", False),
    ("<title>正在检查您的浏览器 - reCAPTCHA</title>请稍后", False),
    ("<title>Just a moment...</title>Verify you are human", False),
    ("<title>Access denied</title>Request blocked", False),
    ("<title>Browser guide</title>How to use reCAPTCHA on a website", True),
    ("<title>Agency</title>Report issued in 1997.", True),
])
def test_fetch_requires_visible_evidence(monkeypatch, body, expected):
    from httpx import AsyncClient, MockTransport, Response
    raw = "<html>" + "<!--" + "padding " * 45 + "-->" + body + "</html>"
    transport = MockTransport(lambda request: Response(200, html=raw))
    monkeypatch.setattr(fetch.httpx, "AsyncClient", lambda **kw: AsyncClient(transport=transport, **kw))
    result = asyncio.run(fetch._fetch_page(URL, 12000))
    assert result["ok"] is expected
    if not expected:
        assert not result["content"] and "visible" in result["note"]


def test_declared_encoding_fallback():
    page = '<meta charset="gb2312">年度资料'
    assert fetch._decode_page(page.encode("gbk"), "text/html") == page
    assert fetch._decode_page(page.encode(), "text/html; charset=gbk") == page
    assert fetch._decode_page("資料".encode("big5"), "text/html; charset=Big5") == "資料"
