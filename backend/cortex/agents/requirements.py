"""Explicit output constraints. Never infer fields from a tool result or an attachment."""
from __future__ import annotations

import json
import re
from decimal import Decimal
from pathlib import PurePosixPath

from .. import files, identity
from . import parallel_files
from .deliverable import Deliverable

_KEY = r'[`"“「\']?([A-Za-z_][A-Za-z0-9_-]{0,63}|[\u4e00-\u9fff]{1,16}?)[`"”」\']?'
_FIELDS = re.compile(
    r"必填字段|必须(?:包含|含有|包括)(?:以下)?(?:字段)?|要求包含(?:字段)?|"
    r"\brequired (?:fields|keys)\b|\bmust (?:include|contain|have)(?: the (?:fields|keys))?\b", re.I)
_END = r"(?=\s*(?:[，,、。；;:：.\n]|(?:这)?[一二两三四五六七八九十\d]*个?字段|和|与|以及|及|and\b|$))"
_FIELD = re.compile(_KEY + _END, re.I)
_SEPARATOR = re.compile(r"\s*(?:[，,、](?:\s*and\b)?|和|与|及|以及|and\b)\s*", re.I)
_TYPES = {
    "数字": (int, Decimal), "数值": (int, Decimal), "number": (int, Decimal),
    "整数": (int,), "integer": (int,), "字符串": (str,), "string": (str,),
    "布尔": (bool,), "boolean": (bool,), "数组": (list,), "array": (list,),
    "对象": (dict,), "object": (dict,),
}


class JsonFields:
    def __init__(self, request):
        self.fields = {}
        if not re.search("json", request, re.I):
            return
        for match in _FIELDS.finditer(request):
            if re.search(r"不|无需|不必|不要|不得|不能", request[max(0, match.start()-2):match.start()]):
                continue
            remaining = request[match.end():].lstrip(" ：:\t")
            while len(self.fields) < 32 and (field := _FIELD.match(remaining)):
                key = field[1]
                if key in self.fields or re.search("必须|类型|字段|可选|例如|返回|其中|输出|不能|不要|不得|禁止|其他|其它", key):
                    break
                self.fields[key] = None
                separator = _SEPARATOR.match(remaining, field.end())
                if not separator:
                    break
                remaining = remaining[separator.end():]
        for field in self.fields:
            typed = re.search(r'(?<![A-Za-z0-9_-])' + re.escape(field) +
                              r'[`"”」\']?\s*(?:必须为|必须是|类型为|应为|为|:|：|must be (?:an? )?)\s*('
                              + "|".join(_TYPES) + r')(?![A-Za-z])', request, re.I)
            if typed:
                self.fields[field] = typed[1].lower()

    def problem(self, body):
        if not self.fields:
            return ""
        obj = json.loads(body, parse_float=Decimal)
        if not isinstance(obj, dict):
            return "需要 JSON 对象"
        issues = []
        for key, kind in self.fields.items():
            if key not in obj:
                issues.append(f"缺少字段 {key}")
            elif kind and type(obj[key]) not in _TYPES[kind]:
                issues.append(f"{key} 必须为 {kind}")
        return "，".join(issues)


class OutputRequirements:
    """Share validation between chat and a single explicitly named output file."""
    def __init__(self, request, targets):
        self.check_links = None
        self.delivery = Deliverable(request, targets)
        self.json = JsonFields(request)
        self.path = PurePosixPath(next(iter(targets))) if len(targets) == 1 else None
        self.rejected_new_file = ""
        self.terms = []
        for match in re.finditer(r'(?:必须包含|必须出现|务必包含|must include)\s*[:：]?\s*'
                                 r'([“「"`][^”」"`\n]{1,100}[”」"`](?:\s*(?:、|和|与|及|and\b)\s*'
                                 r'[“「"`][^”」"`\n]{1,100}[”」"`])*)', request, re.I):
            self.terms.extend(re.findall(r'[“「"`]([^”」"`\n]+)[”」"`]', match[1]))
        limit = re.search(r"(?:^|[，,。；;\s]|回复|回答|正文|全文|总字数|输出|篇幅|请)(?:不超过|最多|控制在)"
                          r"\s*(\d{1,5})\s*个?字(?:以内)?(?!段|节)", request)
        self.max_chars = int(limit[1]) if limit else None

    def problem(self, body, *, as_json=False):
        if as_json:
            return self.json.problem(body)
        missing = [term for term in self.terms if term not in body]
        if missing:
            return "缺少指定原文 " + "、".join(missing[:8])
        if self.max_chars and len(body.strip()) > self.max_chars:
            return f"共 {len(body.strip())} 字，要求最多 {self.max_chars} 字"
        return ""

    def validate_file(self, path, body, *, writing):
        if self.check_links and (issue := self.check_links(body)):
            raise ValueError("报告来源未通过核验，未写入文件。" + issue)
        if self.path != PurePosixPath(path) or self.path.suffix.lower() not in {".json", ".md", ".txt"}:
            return
        problem = self.problem(body, as_json=self.path.suffix.lower() == ".json")
        if problem:
            if writing and not files.resolve_in_workspace(identity.workspace_id(), path).exists():
                self.rejected_new_file = problem
            raise ValueError(f"验收未通过，未写入 {path}。{problem}。请修正内容再提交。")

    def new_file_repair(self, check, tool):
        """One corrected creation, only after validation stopped the original before commit."""
        if (not self.rejected_new_file or not tool or check.rejected or check.failed_commands
                or check.versions or check.attempted_commands or set(check.pending) != {"write"}
                or check.used - {"read", "glob", "grep", "calculator", "unit", "date"}):
            return None
        available = True

        async def once(path, content):
            nonlocal available
            worker = parallel_files.current.get()
            if not available or not worker or path != str(self.path):
                raise ValueError("仅可修正未写入的指定新文件")
            available = False
            # commit() checks the observed absence again before writing.
            worker.remember(files.resolve_in_workspace(identity.workspace_id(), path), None)
            return await tool.coroutine(path=path, content=content)

        return tool.model_copy(update={"coroutine": once})
