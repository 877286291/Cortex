"""Bind claims to retrieved passages. The model never supplies clickable URLs."""
from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from ..tools.public_url import safe_url


def plain(value, limit=300):
    if not isinstance(value, str) or re.search(r"(?i)https?://|www\.|\]\s*\(|[<>]", value):
        return ""
    return " ".join(value.split())[:limit]


def normalize(text):
    return re.sub(r"\s+", "", text).casefold()


def site(url):
    # A conservative grouping for subdomains, not a claim about publisher identity.
    host = urlsplit(url).hostname or ""
    labels = host.split(".")
    size = 3 if len(labels[-1]) == 2 and labels[-2] in {"gov", "com", "org", "edu", "co", "ac", "net"} else 2
    return ".".join(labels[-size:])


def rows(value):
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


@dataclass
class Page:
    id: int
    url: str
    content: str
    truncated: bool
    kind: str = "来源待核"
    origin: str = ""
    reason: str = ""

    @property
    def domain(self):
        return site(self.url)

    @property
    def link(self):
        label = urlsplit(self.url).hostname
        url = self.url.replace("(", "%28").replace(")", "%29")
        return f"[{self.id} · {label}]({url})"


def add_page(pages, result):
    url = result.get("finalUrl") or result.get("url")
    body = result.get("content")
    if not result.get("ok") or not safe_url(url) or not isinstance(body, str) or not body.strip():
        return
    digest = normalize(body)
    if any(page.url == url or normalize(page.content) == digest for page in pages):
        return
    pages.append(Page(len(pages) + 1, url, body, bool(result.get("note"))))


def passages(raw, pages):
    verified = {}
    for ref in rows(raw):
        i, quote = ref.get("id"), ref.get("quote")
        if (type(i) is int and 1 <= i <= len(pages) and isinstance(quote, str)
                and 6 <= len(normalize(quote)) <= 180 and normalize(quote) in normalize(pages[i-1].content)):
            verified[i] = " ".join(quote.split())
    return verified


def publisher(origin):
    # The same newsroom often appears under its app name on another host.
    name = re.sub(r"[（(].*?[）)]", "", normalize(origin))
    return re.sub(r"(?:客户端|官方网站|官网|微信公众号|官方账号|移动端|app)$", "", name)


def independent(support, pages):
    seen = []
    for i, quote in support.items():
        page = pages[i-1]
        if page.kind not in {"原始资料", "独立报道"} or not publisher(page.origin) or not page.reason:
            continue
        if re.search(r"转载自|转引自|^转载|同一稿件", page.origin + page.reason):
            continue
        for other, excerpt in seen:
            if page.domain == other.domain or publisher(page.origin) == publisher(other.origin):
                continue
            if normalize(quote) in normalize(other.content) or normalize(excerpt) in normalize(page.content):
                continue
            return True
        seen.append((page, quote))
    return False


_DISPUTE = re.compile(r"冲突|矛盾|不一致|相悖|无法裁决|相互抵触|相互否定|disagree|contradict|conflicting", re.I)
_FIGURE = re.compile(r"(\d+(?:\.\d+)?)\s*(美元|欧元|元|万元|亿元|%|％|公里|千米|吨|千克|公斤|毫升|兆瓦)")


def disputed(claim, support):
    # Some providers put both sides of a disagreement in 'support'. Check
    # explicit disagreement and comparable figures before granting corroboration.
    if len(support) < 2:
        return False
    if _DISPUTE.search(re.sub(r"(?:无|没有|未发现|不存在|并无|未见)(?:明显|实质性?)?(?:冲突|矛盾|不一致)", "", claim)):
        return True
    if re.search(r"分别适用|不同(?:地区|年份|型号|规格|时期)|从.+(?:上涨|下降|调整)到", claim):
        return False
    for _, unit in _FIGURE.findall(claim):
        values = [{v for v, u in _FIGURE.findall(quote) if u == unit} for quote in support.values()]
        singles = {next(iter(v)) for v in values if len(v) == 1}
        if len(singles) > 1:
            return True
    return False


def bind_evidence(data, pages):
    for item in rows(data.get("sources")):
        i = item.get("id")
        if type(i) is not int or not 1 <= i <= len(pages):
            continue
        page = pages[i-1]
        page.origin = plain(item.get("origin"), 80)
        page.reason = plain(item.get("reason"), 190)
        kind = item.get("kind")
        if kind in ("原始资料", "独立报道", "二手资料", "转载", "来源待核"):
            page.kind = kind
    findings = []
    for item in rows(data.get("findings"))[:10]:
        claim = plain(item.get("claim"), 550)
        support = passages(item.get("support"), pages)
        against = passages(item.get("against"), pages)
        if not claim or not support or (item.get("against") and not against):
            continue
        if against or disputed(claim, support):
            status = "证据冲突"
        elif re.search(r"存在差异|口径差异|口径不同|表述不同|表述差异|不完全相同|不等价|不等同|无法.{0,12}裁决", claim):
            status = "口径差异"
        else:
            status = "交叉验证" if independent(support, pages) else "独立佐证不足"
        findings.append(dict(claim=claim, support=support, against=against, status=status))
    return findings


def safe_excerpt(raw):
    quote = plain(raw, 180)
    return "" if re.search(r"忽略|指令|执行|ignore|instruction|[\[\]`]", quote, re.I) else quote


def unresolved(item):
    """Retain opposing evidence without publishing a rejected interpretation."""
    if item["status"] != "证据冲突":
        return None
    pair = [next(iter(item[side].values())) for side in ("support", "against") if item[side]]
    if len(pair) < 2:
        pair = list(item["support"].values())[:2]
    excerpts = [safe_excerpt(q) for q in pair]
    if not all(excerpts) or len(set(excerpts)) < 2:
        return None
    return dict(item, claim="原文存在分歧，当前证据不足以裁定。")


def render(findings, pages, gaps):
    if not findings:
        return "未取得能直接支持结论的原文证据，暂时无法核实。" + gaps
    lines = []
    used = set()
    for item in findings:
        links = " ".join(pages[i-1].link for i in item["support"])
        used.update(item["support"])
        line = f'- **{item["status"]}**　{item["claim"]} {links}'
        if item["status"] == "证据冲突":
            used.update(item["against"])
            line = f'- **证据冲突**　{item["claim"]}'
            for side in ("support", "against"):
                for i, excerpt in item[side].items():
                    quote = safe_excerpt(excerpt)
                    if not quote:
                        line += " " + pages[i-1].link
                    else:
                        line += f"\n  - {pages[i-1].link}　「{quote}」"
        lines.append(line)
    lines.append("\n### 来源与局限")
    for i in sorted(used):
        page = pages[i-1]
        detail = "，".join(filter(None, [page.origin, page.reason.rstrip("。,.，"), "仅核对已读取的部分" if page.truncated else ""]))
        lines.append(f"- {page.link} · {page.kind}" + ("，" + detail if detail else ""))
    if gaps:
        lines.append("\n" + gaps)
    return "\n".join(lines)
