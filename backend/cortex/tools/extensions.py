"""Deployment-defined aliases of a small set of read-only tools, scoped per run."""
from __future__ import annotations

import asyncio
import difflib
import json
import logging
import re
from functools import lru_cache

from langchain_core.tools import StructuredTool, tool
from pydantic import ConfigDict, TypeAdapter, create_model

from .. import config, files, identity


def _compare(left, right):
    def lines(raw):
        target = files.resolve_in_workspace(identity.workspace_id(), raw)
        if not target.is_file():
            raise ValueError("请选择两个已有的文本文件")
        with target.open("rb") as src:
            data = src.read(131073)
        if len(data) > 131072 or b"\0" in data:
            raise ValueError("只支持不超过 128 KiB、2000 行的文本")
        rows = data.decode("utf-8").splitlines(keepends=True)
        if len(rows) > 2000:
            raise ValueError("只支持不超过 128 KiB、2000 行的文本")
        return rows

    before, after = lines(left), lines(right)
    diff = difflib.unified_diff(before, after, fromfile=left, tofile=right, n=2)
    body = "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in diff)
    return {"left": left, "right": right, "identical": before == after,
            "diff": body[:12000], "truncated": len(body) > 12000}


@tool
async def compare_files(left: str, right: str) -> dict:
    """Compare two small UTF-8 workspace files. Returns unified diff and truncation flag."""
    return await asyncio.to_thread(_compare, left, right)


@lru_cache(maxsize=16)
def _definitions(raw):
    try:
        data = json.loads(raw)
        if isinstance(data, list) and len(data) <= 12 and len(raw) <= 16000:
            return data
    except (ValueError, RecursionError):
        pass
    logging.warning("Invalid CORTEX_TOOL_PRESETS, ignoring presets")
    return []


def _preset(tool, name, description, fixed):
    fields = tool.get_input_schema().model_fields
    if not isinstance(fixed, dict) or not fixed or fixed.keys() - fields.keys():
        raise ValueError("unknown preset parameter")
    for key, value in fixed.items():
        TypeAdapter(fields[key].annotation).validate_python(value, strict=True)
    schema = create_model(name, __config__=ConfigDict(extra="forbid"), **{
        k: (f.annotation, f) for k, f in fields.items() if k not in fixed})

    async def invoke(**kwargs):
        return await tool.ainvoke({**kwargs, **fixed})

    return StructuredTool.from_function(coroutine=invoke, name=name, description=description,
                                        args_schema=schema, metadata={"presetOf": tool.name})


def add_presets(tools):
    if not config.TOOL_PRESETS:
        return tools
    result = list(tools)
    bases = {t.name: t for t in tools if t.name in {"grep", "unit", "project_search", "compare_files"}}
    used = set()
    for spec in _definitions(config.TOOL_PRESETS):
        try:
            name, description = spec["name"], spec["description"]
            if (not re.fullmatch(r"ext_[a-z][a-z0-9_]{0,39}", name) or name in used
                    or not isinstance(description, str) or not 1 <= len(description.strip()) <= 200):
                raise ValueError("invalid preset")
            if spec["tool"] not in bases:
                continue
            result.append(_preset(bases[spec["tool"]], name, description, spec["fixed"]))
            used.add(name)
        except (KeyError, TypeError, ValueError):
            logging.warning("Ignoring invalid read-only tool preset")
    return result
