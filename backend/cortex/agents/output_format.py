"""Narrow final-answer contracts. Keep the user's data and numeric precision intact."""
from __future__ import annotations

import json
import re


def _unique(pairs):
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("duplicate key")
    return values


def _invalid_constant(value):
    raise ValueError(value)


class AnswerFormat:
    def __init__(self, request):
        self.json_only = bool(re.search(
            r"(?:只|仅)(?:需|能)?(?:返回|回复|输出|给出)\s*(?:一个|纯)?\s*JSON(?![a-z])|"
            r"\b(?:return|output) (?:only json|json only)\b", request, re.I))
        self.read_count = bool(re.search(
            r"格式(?:为|是|[:：])\s*[`“]?\s*[\w-]{1,16}\s*[|｜]\s*(?:读取|调用|实际)?次数(?:[。\s`”]|$)", request)
            and re.search(r"读取|重读", request))
        self.keep_context = bool(re.search(
            r"说明|解释|过程|理由|列出|列举|先.{0,10}(?:给出|报告)|另附|同时.{0,8}(?:给|写)|逐次报告|"
            r"\b(?:explain|describe|list|show)\b", request, re.I))
        self.changed = False
        self.reads = 0

    def __bool__(self):
        return self.json_only or self.read_count

    def note(self):
        if self.json_only:
            return "\n最终仅输出合法 JSON，勿加代码围栏或说明。"
        if self.read_count:
            scope = "末行" if self.keep_context else "整个答复"
            return f"\n{scope}只写实际值|实际读取次数，不加说明、标题、前缀或 Markdown。"
        return ""

    def normalize(self, text):
        if self.json_only:
            body = text.strip()
            fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", body, re.I | re.S)
            if fenced:
                body = fenced[1]
            try:
                json.loads(body, object_pairs_hook=_unique, parse_float=str, parse_constant=_invalid_constant)
            except (ValueError, RecursionError):
                return None
        elif self.read_count:
            prefix, _, last = text.strip().rpartition("\n")
            last = last.strip().strip("*` ").strip()
            match = re.fullmatch(r"(?:(?:结果|答案|返回值)\s*[:：]\s*)?[`*]*"
                                 r"([\w./-]+)\s*[|｜]\s*([0-9]+)[`*。]*", last)
            if not match or not self.reads:
                return None
            # Never hide a failed or partial operation behind a success-looking line.
            if not self.keep_context and not re.search(
                    r"错误|失败|无法|未能|异常|缺少|未完成|未发起|未找到|不足|拒绝|error|fail|unable", prefix, re.I):
                prefix = ""
            body = (prefix + "\n" if prefix else "") + f"{match[1]}|{self.reads}"
        else:
            return text
        self.changed |= body != text.strip()
        return body


def validate_json_file(content, *, unwrap=False):
    """Validate without reserializing numbers, whitespace or key order."""
    if unwrap:
        fenced = re.fullmatch(r"\s*```(?:json)?\s*(.*?)\s*```\s*", content, re.I | re.S)
        if fenced:
            content = fenced[1]
    try:
        json.loads(content, object_pairs_hook=_unique, parse_float=str, parse_constant=_invalid_constant)
    except (ValueError, RecursionError) as exc:
        raise ValueError(f"未写入，JSON 校验失败，请修正后再提交：{str(exc)[:150]}") from exc
    return content
