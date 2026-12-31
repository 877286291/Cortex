"""End-to-end research turns with the network and model replaced at their boundaries."""
import json

import pytest
from langchain_core.messages import AIMessage

from cortex import config
from cortex.tools import fetch, search_pro
from test_turn_check import invoke, isolated


def answer(**data):
    return AIMessage(content=json.dumps(data, ensure_ascii=False))


A = "https://agency.gov.cn/notice"
B = "https://university.edu.cn/news"
X = "https://example.org/unavailable"
ONE = "青禾展馆自今年五月一日起每天九点开放。"
TWO = "经本校现场核实，青禾展馆每天九点开放。"


@pytest.fixture
def network(monkeypatch):
    calls = []
    pages = {A: ONE, B: TWO}

    async def search(query):
        calls.append(query)
        return [dict(url=u, title="展馆", snippet="未经核对的摘要") for u in (
            [X, A] if query == "青禾展馆 开放" else [A + "#top", B])]

    async def read(url, cap):
        calls.append(url)
        return dict(url=url, finalUrl=url, ok=url in pages, content=pages.get(url, ""))

    monkeypatch.setattr(config, "ZHIPU_API_KEY", "test")
    monkeypatch.setattr(search_pro, "_search", search)
    monkeypatch.setattr(fetch, "_fetch_page", read)
    return calls, pages


def finding(*links, claim="青禾展馆每天九点开放。", contrary=()):
    return dict(claim=claim, support=[dict(id=i, quote=q) for i, q in links],
                against=[dict(id=i, quote=q) for i, q in contrary])


def report(*findings):
    return answer(sources=[dict(id=1, origin="管理局", kind="原始资料", reason="管理部门公告"),
                           dict(id=2, origin="大学", kind="独立报道", reason="现场核实")],
                  findings=findings)


def test_research_uses_distinct_queries_reads_and_persists_verified_links(monkeypatch, network):
    calls, _ = network
    md, updates = {}, []
    reply, _ = invoke(monkeypatch, [
        answer(query="青禾展馆 开放"), answer(query="青禾展馆 开馆时间 实地"),
        report(finding((1, ONE), (2, TWO))), answer(reject=[])],
        "/deep-research 青禾展馆开馆时间", metadata=md, updates=updates)
    assert [c for c in calls if not c.startswith("http")] == ["青禾展馆 开放", "青禾展馆 开馆时间 实地"]
    assert calls.count(A) == 1 and A + "#top" not in calls
    assert "交叉验证" in reply and "九点" in reply and "原始资料" in reply
    assert A in reply and B in reply and X not in reply
    assert updates[-1]["remaining"] == 0
    assert md["research"]["corroborated"] == 1 and md["acceptance"]["status"] == "checked"


def test_given_urls_only_conflicting_prices_must_remain_attributed(monkeypatch, network):
    calls, pages = network
    pages[A] = "青禾展馆2025年票价为40元。"
    pages[B] = "现场票价为60元，适用于2025年。"
    md = {}
    text, _ = invoke(monkeypatch, [
        report(finding((1, pages[A]), claim="公告为40元，现场记录为60元，无法确定。", contrary=[(2, pages[B])])),
        answer(reject=[])], f"深度调研，仅根据 {A} 和 {B} 核对票价。", metadata=md)
    assert calls == [A, B]
    assert "证据冲突" in text and "40元" in text and "60元" in text and A in text and B in text
    assert md["research"]["conflicts"] == 1 and md["research"]["corroborated"] == 0


@pytest.mark.parametrize("other", ["https://news.agency.gov.cn/story", B])
def test_same_publisher_or_copied_article_is_not_independent(monkeypatch, network, other):
    _, pages = network
    pages[other] = TWO if other != B else ONE
    text, _ = invoke(monkeypatch, [
        report(finding((1, ONE), (2, pages[other]))), answer(reject=[])],
        f"/deep-research 只读 {A} 和 {other} 核对开馆时间")
    assert "独立佐证不足" in text and "交叉验证" not in text


def test_invalid_or_rejected_claims_never_reach_the_answer(monkeypatch, network):
    md = {}
    text, _ = invoke(monkeypatch, [
        report(finding((1, "原文没有这一段"), claim="未找到的证据"),
               finding((1, ONE), claim="被拒绝的主张"), finding((42, ONE), claim="错误编号"),
               finding((1, ONE), claim="https://invented.example.org")),
        answer(reject=[1])], f"深入调研，仅参考 {A}。", metadata=md)
    assert "无法核实" in text and md["acceptance"]["status"] == "incomplete"
    assert not any(word in text for word in ["未找到的证据", "被拒绝", "错误编号", "invented"])


@pytest.mark.parametrize("text,enabled", [
    ("联网查一下开馆时间", True), ("不要深度调研，简单说说", True), ("什么是深度调研？", True),
    ("/deep-research", True), ("/deep-research 不要联网，仅依据手头资料", True),
    ("请深度调研展馆开门时间", False), ("请深度调研，只根据 report.md 总结内容", True)])
def test_no_automatic_search_for_quick_or_restricted_requests(monkeypatch, network, text, enabled):
    md = {}
    invoke(monkeypatch, [AIMessage(content="没有更多资料。")], text, metadata=md, webSearch=enabled)
    assert "research" not in md and not network[0]


def test_rejected_resolution_preserves_original_conflicting_figures(monkeypatch, network):
    _, pages = network
    pages[A] = "青禾展馆周六票价为40元。"
    pages[B] = "同一展馆周六票价为60元。"
    md = {}
    text, _ = invoke(monkeypatch, [
        report(finding((1, pages[A]), claim="真实票价一定是50元", contrary=[(2, pages[B])])),
        answer(reject=[1])], f"/deep-research 仅根据 {A} 和 {B} 核查票价冲突", metadata=md)
    assert "50元" not in text and "40元" in text and "60元" in text and "证据冲突" in text
    assert md["research"]["conflicts"] == 1


def test_a_report_does_not_accept_an_unread_link_or_unanchored_fallback(monkeypatch, network):
    _, pages = network
    text, _ = invoke(monkeypatch, [
        answer(sources=[], findings=[finding((1, "虚构的原文片段"))], gaps="编造的消息称开门时间为23点"),
        report(finding((1, pages[A]))), answer(reject=[])],
        f"/deep-research 只用 {A} 核实开馆时间")
    assert "23点" not in text and "九点" in text and A in text


@pytest.mark.parametrize("claim", ["两方票价冲突，分别为40元、60元。", "两份公告的票价为40元和60元。"])
def test_contradictory_figures_are_not_corroboration_even_if_both_marked_support(monkeypatch, network, claim):
    _, pages = network
    pages[A] = "展馆本周六票价为40元。"
    pages[B] = "现场核实周六票价为60元。"
    md = {}
    text, _ = invoke(monkeypatch, [report(finding((1, pages[A]), (2, pages[B]), claim=claim)),
                                      answer(reject=[])],
                     f"/deep-research 只用 {A} 和 {B} 核实票价", metadata=md)
    assert "证据冲突" in text and "交叉验证" not in text and md["research"]["conflicts"] == 1
    assert "40元" in text and "60元" in text


def test_secondhand_accounts_alone_are_not_independent_verification(monkeypatch, network):
    data = json.loads(report(finding((1, ONE), (2, TWO))).content)
    for source in data["sources"]:
        source["kind"] = "二手资料"
    text, _ = invoke(monkeypatch, [answer(**data), answer(reject=[])],
                     f"/deep-research 只用 {A} 和 {B} 核实开门时间")
    assert "独立佐证不足" in text


def test_source_scope_applies_to_written_report(monkeypatch, network, tmp_path):
    from test_turn_check import call
    text, _ = invoke(monkeypatch, [
        report(finding((1, ONE))), answer(reject=[]),
        call("write", path="result.md", content="虚构来源 [x](https://invented.example.org/abc)"),
        AIMessage(content="文件已保存"), AIMessage(content="没有写入")],
        f"/deep-research 只参考 {A} 核实时间，写入 result.md")
    assert not (tmp_path / "tester" / "result.md").exists()
    assert "文件已保存" not in text


def test_discovery_recovers_when_first_queries_return_no_readable_pages(monkeypatch, network):
    calls, pages = network
    async def search(query):
        calls.append(query)
        return [dict(url=A if query == "青禾一手公告" else X)]
    monkeypatch.setattr(search_pro, "_search", search)
    text, _ = invoke(monkeypatch, [
        answer(query="青禾首次查询"), answer(query="青禾替代查询"), answer(query="青禾一手公告"),
        report(finding((1, pages[A]))), answer(reject=[])],
        "请深度调研青禾展馆的开馆时间。")
    assert "九点" in text and A in text and calls.count(X) == 1


def test_search_does_not_trust_a_guessed_site_filter(monkeypatch, network):
    calls, _ = network
    invoke(monkeypatch, [answer(query="青禾展馆 开放 site:typo.example.org"), answer(query="青禾展馆 记者"),
                         report(finding((1, ONE), (2, TWO))), answer(reject=[])], "请深度调研青禾展馆开门时间")
    assert calls[0] == "青禾展馆 开放"


def test_same_wire_service_on_two_domains_does_not_count_twice(monkeypatch, network):
    data = json.loads(report(finding((1, ONE), (2, TWO))).content)
    data["sources"][0].update(origin="远山新闻（经甲网发布）")
    data["sources"][1].update(origin="远山新闻客户端", kind="原始资料")
    text, _ = invoke(monkeypatch, [answer(**data), answer(reject=[])],
                     f"/deep-research 核对开门时间，只看 {A} 和 {B}")
    assert "独立佐证不足" in text and "交叉验证" not in text
