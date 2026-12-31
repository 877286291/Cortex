"""Verify explicit CSV group sums before committing a generated table."""
from __future__ import annotations

import asyncio
import csv
import io
import json
import re
from decimal import Decimal, ROUND_HALF_UP, localcontext
from pathlib import PurePosixPath

from .. import files, identity, online_table

_GROUP = re.compile(r"(?:按|按列|group by\s+)\s*[`'\"“]?([\w-]+?)[`'\"”]?\s*(?:分组)?\s*"
                    r"(?:汇总|合计|求和|sum)\s*[`'\"“]?([\w-]+)", re.I)
_FILE = re.compile(r"[\w./-]+\.csv\b", re.I | re.ASCII)
_OUTPUT = re.compile(r"写入|写到|保存到|输出到|导出到|\b(?:write|save|export) (?:to )?", re.I)
_FILTER = re.compile(r"筛选|过滤|排除|仅|只统计|只[算计取]|去重|忽略|不含|平均|四舍五入|换算|条件|大于|小于|且|同时满足|[<>=]|"
                     r"\b(?:where|only|exclude|filter|round|distinct|average)\b", re.I)
_EQUALITY = re.compile(
    r"(?:筛选|过滤出|仅保留|只统计|\bwhere\b)\s*[`“\"]?([\w-]+?)[`”\"]?\s*(?:等于|为|==?|\bis\b)\s*"
    r"(?:[`“\"']([\w.-]+)[`”\"']|([\w.-]+?))\s*(?:的(?:记录|行|数据))?\s*(?=[，,。;；]|$)", re.I)
_NUMBER = re.compile(r"[+-]?\d{1,24}(?:\.\d{1,12})?")


def _table(body, key, value, *, output=False, condition=None):
    """Return None for unsupported input, never infer a zero from missing data."""
    rows = csv.DictReader(io.StringIO(body.lstrip("\ufeff")), strict=True)
    names = rows.fieldnames or []
    if names.count(key) != 1 or names.count(value) != 1:
        return None
    if condition and names.count(condition[0]) != 1:
        return None
    result = {}
    with localcontext() as ctx:
        ctx.prec = 50
        for row in rows:
            if condition:
                column, wanted = condition
                if row[column] is None or None in row:
                    return None
                if row[column] != wanted:
                    continue
            k, n = row[key], (row[value] or "").strip()
            if not k or not _NUMBER.fullmatch(n) or None in row or (output and k in result):
                return None
            result[k] = result.get(k, Decimal(0)) + Decimal(n)
    return result


class GroupSum:
    def __init__(self, sources, target, key, value, *, explicit_header=False, condition=None):
        self.sources = sources
        self.target = target
        self.key, self.value = key, value
        self.snapshots = {}
        self.checked = self.blocked = self.corrected = 0
        self.write_receipt = ""
        self.explicit_header = explicit_header
        self.condition = condition

    @classmethod
    def parse(cls, text, previous=""):
        if re.search(r"同样规则|相同规则|原规则|same rules?", text, re.I) and not _FILE.search(text):
            if _FILTER.search(text) or not re.search(r"更新|重新|重算|update|recompute", text, re.I):
                return None
            text = previous
        if len(text) > 4096 or re.search(r"关联|联接|\bjoin\b|\.xlsx|\.json", text, re.I):
            return None
        split = _OUTPUT.split(text)
        group = _GROUP.search(text) if len(split) == 2 else None
        match = _EQUALITY.search(text)
        rest = text if not match else text[:match.start()] + text[match.end():]
        if not group or _FILTER.search(rest):
            return None
        condition = None
        if match:
            wanted = match[2] or match[3]
            if re.search("且|或|并且|以及|不等|大于|小于|的行|的记录", wanted):
                return None
            condition = match[1], wanted
        sources, targets = [list(map(PurePosixPath, _FILE.findall(part))) for part in split]
        if (not 1 <= len(sources) <= 8 or len(targets) != 1 or targets[0] in sources
                or len(set(sources)) != len(sources) or group[1] == group[2]):
            return None
        header = re.search(r"(?:表头|header)\s*[:：]?\s*[\x60'\"]?" + re.escape(group[1])
                           + r"\s*,\s*" + re.escape(group[2]) + r"(?![\w-])", text, re.I)
        return cls(set(sources), targets[0], *group.groups(), explicit_header=bool(header), condition=condition)

    def totals(self):
        if self.snapshots.keys() != self.sources:
            return None
        totals = {}
        with localcontext() as ctx:
            ctx.prec = 50
            for _, part in self.snapshots.values():
                for key, n in part.items():
                    totals[key] = totals.get(key, Decimal(0)) + n
        return totals

    def observe(self, data):
        path = PurePosixPath(data["path"].strip())
        if path not in self.sources:
            return data
        self.snapshots.pop(path, None)
        if data.get("startLine") != 1 or data.get("totalLines") == -1:
            return data
        if data.get("truncated") or data.get("size", 0) > files.MAX_READ_BYTES:
            # The read tool pages text. Compute independently over the bounded full input.
            with files.resolve_in_workspace(identity.workspace_id(), str(path)).open("rb") as src:
                raw = src.read(online_table.MAX_BYTES + 1)
            if len(raw) > online_table.MAX_BYTES:
                raise ValueError("CSV 超过 2 MiB，请拆分后统计")
            full = online_table.parse(raw, "csv")
            data = {**data, "rowCount": full["rowCount"]}
            body = raw.decode("utf-8")
        else:
            body = "\n".join(line.partition("| ")[2] for line in data["content"].split("\n"))
        try:
            part = _table(body, self.key, self.value, condition=self.condition)
        except csv.Error:
            return data
        if part is None:
            return data
        self.snapshots[path] = body, part
        totals = self.totals()
        if totals and len(totals) <= 32 and sum(map(len, totals)) < 512:
            return {**data, "groupSum": {k: str(n) for k, n in totals.items()}}
        return data

    def validate(self, content, *, repair=False):
        totals = self.totals()
        if totals is None:
            raise ValueError("请先完整读取所有源表，确认分组列、数值列及数据格式，再生成汇总表。")
        uid = identity.workspace_id()
        for path, (body, _) in self.snapshots.copy().items():
            with files.resolve_in_workspace(uid, str(path)).open('rb') as src:
                if src.read(online_table.MAX_BYTES + 1) != body.encode():
                    raise ValueError("源表已变化，请重新读取再汇总。")
        self.checked += 1
        try:
            actual = _table(content, self.key, self.value, output=True)
        except csv.Error:
            actual = None
        if actual != totals:
            self.blocked += 1
            if repair and self.explicit_header and actual and actual.keys() == totals.keys():
                # Repair only the numeric column of an unambiguous full write. Never
                # manufacture missing groups, change the sort order or repair edits.
                rows = list(csv.reader(io.StringIO(content.lstrip("\ufeff")), strict=True))
                if rows[0] == [self.key, self.value] and all(len(row) == 2 for row in rows):
                    output = io.StringIO()
                    ending = "\r\n" if "\r\n" in content else "\n"
                    writer = csv.writer(output, lineterminator=ending)
                    writer.writerow(rows[0])
                    for key, value in rows[1:]:
                        writer.writerow([key, value if actual[key] == totals[key] else format(totals[key], "f")])
                    fixed = output.getvalue()
                    if not content.endswith("\n"):
                        fixed = fixed.removesuffix(ending)
                    if content.startswith("\ufeff"):
                        fixed = "\ufeff" + fixed
                    if _table(fixed, self.key, self.value, output=True) == totals:
                        return fixed
            mismatch = [(k, str(n)) for k, n in totals.items() if not actual or actual.get(k) != n]
            raise ValueError(f"分组求和不符，未写入。检查重复行、额外组及缺失组。应有 {len(totals)} 组，"
                             f"差异示例（组名、正确合计）{str(mismatch[:5])[:400]}")

    def bind(self, tools):
        # Copies retain the original validation schemas. No shared global tool is changed.
        original = {t.name: t.coroutine for t in tools if t.name in {"read", "write", "edit"}}

        async def read(**kwargs):
            return await asyncio.to_thread(self.observe, await original["read"](**kwargs))

        async def write(path, content):
            if PurePosixPath(path.strip()) == self.target:
                fixed = await asyncio.to_thread(self.validate, content, repair=True)
                result = await original["write"](path=path, content=content if fixed is None else fixed)
                # Even a correct write can be followed by invented counts or URLs.
                # For an explicit two-column export, report the verified file itself.
                if self.explicit_header:
                    action = "重新核算并纠正" if fixed is not None else "核对"
                    self.write_receipt = f"已按源表{action}分组合计，写入 {self.target}。"
                    body = content if fixed is None else fixed
                    if len(body) <= 2000:
                        self.write_receipt += "\n\n" + "\n".join("    " + line for line in body.splitlines())
                if fixed is not None:
                    self.corrected += 1
                    return {**result, "corrected": True, "verifiedCSV": fixed if len(fixed) <= 2000 else "已按源表纠正合计，请读取成品核对"}
                return result
            return await original["write"](path=path, content=content)

        async def edit(path, **kwargs):
            if PurePosixPath(path.strip()) != self.target:
                return await original["edit"](path=path, **kwargs)
            result = await asyncio.to_thread(files.edit_text_file, identity.workspace_id(), path,
                                             **kwargs, validate=self.validate)
            self.write_receipt = ""
            return result

        wrappers = {"read": read, "write": write, "edit": edit}
        return [t.model_copy(update={"coroutine": wrappers[t.name]}) if t.name in wrappers else t for t in tools]


class ExactAnswer:
    """Check an unambiguous arithmetic query only when the reply is a bare number."""

    def __init__(self, value):
        self.value = value

    def verify(self, text):
        answer = text.strip()
        if _NUMBER.fullmatch(answer) and Decimal(answer) != self.value:
            return format(self.value, 'f')
        return text


def exact_answer(text):
    # Bounded grammar. No evaluation of user-supplied Python or approximate division.
    if len(text) > 160:
        return None
    request = re.fullmatch(r"(?:请)?(?:计算|算一下|calculate)\s*([0-9. +*×−-]+?)"
                           r"(?:[，,。 ]*(?:只(?:给|要|返回|输出)(?:结果|数字)|number only))?[。？? ]*",
                           text.strip(), re.I)
    if not request:
        return None
    expr = request[1].replace("×", "*").replace("−", "-")
    if not re.fullmatch(r"\d+(?:\.\d+)?(?: *[+*-] *\d+(?:\.\d+)?)+", expr):
        return None
    with localcontext() as ctx:
        ctx.prec = 180
        value = Decimal(0)
        for term in expr.replace("-", "+-").split("+"):
            product = Decimal(1)
            for factor in term.split("*"):
                product *= Decimal(factor.replace(' ', ''))
            value += product
        return ExactAnswer(value)


class RoundedFields:
    """Check JSON amounts against complete calculations for explicit final rounding."""

    def __init__(self, places):
        self.places = places
        self.values = set()
        self.named = {}
        self.retries = 0

    @classmethod
    def parse(cls, text):
        if "四舍五入" not in text or not re.search(
                r"(?:返回|输出|回复|给出|生成|用|以|return|output)\s*(?:一个|为|成|纯)?\s*json", text, re.I):
            return None
        match = re.search(r"四舍五入(?:到|至)(?:小数点后)?\s*(分|[0-9一二三四五六七八九])(?:位)?", text)
        if not match:
            return None
        raw = match[1]
        places = 2 if raw == "分" else int(raw) if raw.isdigit() else "零一二三四五六七八九".index(raw)
        return cls(places)

    def note(self):
        return (f"\n用一次 calculator，expression 按 JSON 键写成多条赋值，用分号连接，后式直接引用前式变量。"
                f"不要拆分调用或舍入中间值。最终各字段用 rounded 中的结果（{self.places} 位）。")

    def _round(self, raw):
        with localcontext() as ctx:
            ctx.prec = 620
            rounded = Decimal(raw).quantize(Decimal(1).scaleb(-self.places), rounding=ROUND_HALF_UP)
        self.values.add(rounded)
        return format(rounded, "f")

    def observe(self, data):
        expression = data.get("expression", "")
        operation = r"(?<=[\w)])\s*[-+*/%^]|(?:ceil|floor|min|max|round)\s*\("
        if "results" in data:
            computed = {}
            for statement in expression.strip().rstrip(";").split(";"):
                key, _, formula = statement.partition("=")
                key = key.strip()
                if key in data["results"] and re.search(operation, formula):
                    computed[key] = self._round(data["results"][key])
                    self.named[key] = Decimal(computed[key])
            data["rounded"] = computed
        elif re.search(operation, expression):
            data["rounded"] = self._round(data["result"])

    def bind(self, tools):
        async def calculate(expression):
            data = await original(expression)
            self.observe(data)
            return data

        original = next(t.coroutine for t in tools if t.name == "calculator")
        return [t.model_copy(update={"coroutine": calculate}) if t.name == "calculator" else t for t in tools]

    def supports(self, text):
        body = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", text, flags=re.I)
        try:
            data = json.loads(body, parse_float=Decimal, parse_int=Decimal)
        except (ValueError, RecursionError):
            return False
        if not isinstance(data, dict):
            return False
        numbers = {k: v for k, v in data.items() if isinstance(v, Decimal)}
        return bool(numbers) and all(v == self.named[k] if k in self.named else v in self.values
                                     for k, v in numbers.items())
