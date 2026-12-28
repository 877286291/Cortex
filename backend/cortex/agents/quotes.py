"""Verify quote comparisons and filtered totals from source data before reuse."""
from __future__ import annotations

import asyncio
import csv
import re
from decimal import Decimal

from .. import files, identity

_PRICE = r"[0-9]{1,12}(?:\.[0-9]{1,2})?"
_NAME = r"[\w-]{1,32}"
_PATH = re.compile(r"(?<![a-zA-Z0-9_./-])([a-zA-Z0-9_-][a-zA-Z0-9_./-]*\.(?:csv|md|txt))(?![a-zA-Z0-9_./-])", re.I)
_MONTHS = re.compile(r"(?<![\d.])([1-9]\d{0,2})\s*个?月")


def _rates(body):
    rows = list(csv.reader(body.lstrip("\ufeff").splitlines(), strict=True))
    if not 3 <= len(rows) <= 33:
        return
    header = rows[0]
    if (len(header) not in (2, 3) or header[0] not in ("厂商", "供应商", "公司")
            or header[1] not in ("月价元", "月费元", "月价", "月费", "月价(元)", "月费(元)")
            or (len(header) == 3 and header[2] != "自报小时")):
        return
    rates = {}
    for row in rows[1:]:
        if (len(row) != len(header) or not re.fullmatch(_NAME, row[0])
                or row[0] in rates or not re.fullmatch(_PRICE, row[1])):
            return
        rates[row[0]] = Decimal(row[1])
    return rates


def _values(body, pattern, names):
    matches = re.findall(pattern, body)
    if len(matches) == len(names) and {name for name, _ in matches} == names:
        return {name: Decimal(value) for name, value in matches}


def comparison(sources, months):
    """Accept one unambiguous rate sheet, independent SLA review and fixed fees."""
    if len(sources) != 3 or any(len(v) > 8192 for v in sources.values()):
        return
    tables = [p for p in sources if p.lower().endswith(".csv")]
    if len(tables) != 1:
        return
    try:
        rates = _rates(sources[tables[0]])
    except csv.Error:
        return
    if not rates:
        return
    docs = [re.sub(r"\s+", "", body) for p, body in sources.items() if p != tables[0]]
    if "一次性" in docs[0]:
        docs.reverse()
    review, fees = docs
    limits = re.findall(r"(?:不超过|≤)([0-9]{1,4})小时", review)
    if (len(limits) != 1 or not re.search(r"独立(?:复核|复测)(?:优先|为准)", review)
            or re.search(r"例外|豁免|取消|作废|未生效|草案|另须|还须|无需|无效|不再|改为|至少|认证|禁用|排除|黑名单|资格|暂缓|不得参", review)
            or "一次性" not in fees or _MONTHS.findall(fees) != [str(months)]
            or re.search(r"折扣|优惠|税|抵扣|另加|另收|减免|返还|阶梯|调整|变更|赠送|草案|%|％|另计|附加|返现|浮动",
                         re.sub(r"(?:没有|无)其他费用或折扣", "", fees))):
        return
    # Match from a field boundary, not the suffix of a different supplier's name.
    names = set(rates)
    alternatives = "|".join(map(re.escape, names))
    start = rf"(?:^|[，,。；;：:、])({alternatives})"
    hours = _values(review, start + r"(?:在)?(?:最终)?(?:复测|复核)(?:为|[:：])?([0-9]{1,4})小时", names)
    fixed = _values(fees, start + rf"(?:[:：]|为)?({_PRICE})元", names)
    # Extra amounts or deadlines signal an unsupported pricing condition.
    if (not hours or not fixed or fees.count("元") != len(names)
            or review.count("小时") != len(names) + 1):
        return
    limit = Decimal(limits[0])
    prices = {n: rate * months + fixed[n] for n, rate in rates.items() if hours[n] <= limit}
    if not prices:
        return
    winner = min(prices, key=prices.get)
    if list(prices.values()).count(prices[winner]) != 1:
        return
    lines = [f"入选 {winner}，合格者中 {months} 个月总价最低，为 {prices[winner]} 元。",
             f"独立复核优先于自报，交付上限 {limit} 小时。"]
    for name, rate in rates.items():
        line = f"- {name}复测 {hours[name]} 小时，"
        if name not in prices:
            line += "超过时效门槛，淘汰。"
        else:
            line += f"合格，月价 {rate} × {months} + 一次性费用 {fixed[name]} = {prices[name]} 元。"
            if name != winner:
                line += f"比入选者高 {prices[name] - prices[winner]} 元。"
        lines.append(line)
    return "\n".join(lines) + "\n\n依据 " + "、".join(sources)


class SourceCheck:
    """Recompute a small result from complete, version-checked source pages."""
    description = "计算结果"
    field = "verifiedAmount"

    def __init__(self, paths, target):
        self.paths, self.target = paths, target
        self.sources = {}
        self.verified = None
        self.saved = None

    def derive(self):
        raise NotImplementedError

    def observe(self, path, content):
        if path in self.paths:
            self.sources.pop(path, None)
            if content and len(content) <= 8192:
                self.sources[path] = "\n".join(line.partition("| ")[2] for line in content.split("\n"))
            self.verified = self.derive() if len(self.sources) == len(self.paths) else None

    def seed(self, pages):
        for path, content in pages.items():
            self.observe(path, content)
        if not self.current():
            self.verified = None
            self.sources.clear()

    def current(self):
        if not self.verified:
            return False
        try:
            uid = identity.workspace_id()
            target = files.resolve_in_workspace(uid, self.target) if self.target else None
            for path, body in self.sources.copy().items():
                source = files.resolve_in_workspace(uid, path)
                if not source.is_file() or source == target:
                    return False
                with source.open("rb") as src:
                    raw = body.encode()
                    if src.read(len(raw) + 1) != raw:
                        return False
        except (OSError, ValueError):
            return False
        return True

    def bind(self, tools):
        original = {t.name: t.coroutine for t in tools if t.name in {"read", "write"}}

        async def read(**kwargs):
            data = await original["read"](**kwargs)
            whole = data.get("startLine") == 1 and not data.get("truncated") and not data.get("notice")
            self.observe(data.get("path"), data.get("content") if whole else None)
            if self.verified:
                return {**data, self.field: self.verified}
            return data

        async def write(path, content):
            body = self.verified
            if path != self.target or not await asyncio.to_thread(self.current) or body != self.verified:
                raise ValueError("无法核实所有来源或目标路径，请核对路径并完整重读源文件。")
            result = await original["write"](path=path, content=body)
            self.saved = body
            return {**result, self.field: body}

        handlers = {"read": read}
        if self.target:
            handlers["write"] = write
        return [t.model_copy(update={"coroutine": handlers[t.name]}) if t.name in handlers else t for t in tools]


class QuoteCheck(SourceCheck):
    description = "比价结论"
    field = "verifiedComparison"

    def __init__(self, paths, months, target):
        super().__init__(paths, target)
        self.months = months

    def derive(self):
        return comparison({p: self.sources[p] for p in self.paths}, self.months)

    @classmethod
    def parse(cls, text, previous=""):
        if re.search(r"JSON|表格|逐字|原文|翻译|补充|追加|附加|对照|字以内|模板|格式|仅返回|只回复|只给|链接|"
                     r"附件|图表|改写|备份|不要写|不写|勿写|禁止|不要保存|举例|假设|模拟写|怎么|如何|方案|风险|"
                     r"分析|评估|例外|保留意见|建议|同时|附上|证书|资质|惩罚|违约|权重|质量|信用", text, re.I):
            return
        target = None
        if re.search(r"整理成|保存为|另存为|写入", text) and re.search(r"结论|比价|入选|落选", text):
            outputs = _PATH.findall(text)
            if len(outputs) != 1 or not outputs[0].endswith((".md", ".txt")):
                return
            if re.search(r"更新|重新|修改|改动|改为|变更|按新|换个|忽略|折扣|税|另加|不同|不再|不要使用", text):
                return
            target, text = outputs[0], previous
        paths = _PATH.findall(text)
        periods = _MONTHS.findall(text)
        if (len(paths) != 3 or sum(p.endswith(".csv") for p in paths) != 1 or len(set(paths)) != 3
                or target in paths or any(".." in path.split("/") for path in paths) or len(periods) != 1
                or re.search(r"写入|保存|编辑|写到|生成|另存|备份|修改|JSON|表格|格式|仅返回|只回复|只给|附件", text)
                or not re.search(r"厂商|供应商|报价|比价", text)
                or not re.search(r"最低|最便宜", text) or "一次性" not in text or not re.search(r"时效|小时|交付", text)
                or not re.search(r"复核|复测", text) or re.search(r"不含|排除|折扣|权重|评分|税|最高", text)):
            return
        return cls(paths, int(periods[0]), target)


class FilteredAmount(SourceCheck):
    """A single explicit CSV status filter and a bare money total."""

    @classmethod
    def parse(cls, text, previous=""):
        export = re.fullmatch(
            r"(?:请)?(?:把|将)(?:刚才|上轮|上述)的?(?:总额|合计|总金额)(?:单独)?(?:放到|保存到|写入)\s*"
            r"([\w/-]+\.txt)\s*里?[，,](?:里面)?只(?:要|写|放)数字(?:[，,]原表(?:别动|不变))?[。.]?", text.strip())
        query = previous if export else text
        match = re.fullmatch(
            r"(?:请)?读取\s*([\w/-]+\.csv)\s*[，,]按\s*([a-zA-Z_-]{1,32})\s*状态(?:汇总|合计|求和)金额"
            r"(?:[，,](?:退款|待付款|未付|取消|其它|其他|其余|和|、){1,5}不计)?[。；，,]只(?:报|给|返回|回答)(?:总额|总金额|数字)[。.]?", query.strip())
        if match:
            result = cls([match[1]], export[1] if export else None)
            result.status = match[2]
            return result

    def derive(self):
        rows = csv.DictReader(self.sources[self.paths[0]].lstrip("\ufeff").splitlines(), strict=True)
        total = Decimal(0)
        found = False
        try:
            fields = rows.fieldnames or []
            if (len(fields) != len(set(fields)) or len(set(fields) & {"amount", "金额"}) != 1
                    or len(set(fields) & {"status", "状态"}) != 1):
                return
            for row in rows:
                amount = row.get("amount") or row.get("金额")
                status = row.get("status") or row.get("状态")
                if None in row or None in row.values() or not status or not amount or not re.fullmatch("-?" + _PRICE, amount):
                    return
                if status == self.status:
                    found = True
                    total += Decimal(amount)
        except csv.Error:
            return
        if found:
            return format(total, "f")
