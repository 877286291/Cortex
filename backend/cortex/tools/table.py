"""Bounded, read-only aggregation. No SQL, expressions, or workbook formulas execute."""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import operator
import zipfile
from decimal import Decimal, localcontext
from pathlib import Path
from typing import Annotated, Literal

from langchain_core.tools import tool
from pydantic import BaseModel, Field

from .. import files, identity, online_table
from ..source_errors import SourceError

Column = Annotated[str, Field(min_length=1, max_length=80)]
_COMPARE = {"gt": operator.gt, "ge": operator.ge, "lt": operator.lt, "le": operator.le}


class Condition(BaseModel, extra="forbid"):
    column: Column
    op: Literal["eq", "ne", "gt", "ge", "lt", "le", "contains"]
    value: str


class Join(BaseModel, extra="forbid"):
    source: str
    left: Column
    right: Column
    sheet: str = ""
    how: Literal["left", "inner"] = "left"


def _workbook(raw, sheet):
    from openpyxl import load_workbook
    from openpyxl.utils.exceptions import InvalidFileException

    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if len(archive.filelist) > 1000 or sum(f.file_size for f in archive.filelist) > 16 * 1024**2:
                raise SourceError("Excel 解压后过大，请拆分工作簿")
        workbook = load_workbook(io.BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        try:
            sheets = [ws.title for ws in workbook.worksheets]
            if not sheets or sheet and sheet not in sheets:
                raise SourceError(f"请选择已有工作表 {sheets[:20]}")
            selected = workbook[sheet or sheets[0]]
            selected.reset_dimensions()
            rows = []
            header = None
            for i, cells in enumerate(selected.iter_rows(), 1):
                if i > online_table.MAX_ROWS + 1 or len(cells) > online_table.MAX_COLUMNS:
                    raise SourceError("Excel 最多支持 10000 行数据、50 列")
                if any(c.data_type in ("f", "e") for c in cells):
                    raise SourceError("工作表含公式或错误单元格，请先核对并转为值")
                values = ["" if c.value is None else str(c.value).strip() for c in cells]
                if header is None:
                    header = values
                    if not header or len(set(header)) != len(header) or any(not v or len(v) > 80 for v in header):
                        raise SourceError("Excel 首行需要非空且唯一的列名")
                elif any(values):
                    if len(values) > len(header):
                        raise SourceError(f"Excel 第 {i} 行超出表头范围")
                    rows.append(dict(zip(header, values)))
            if not rows:
                raise SourceError("工作表没有数据")
            return rows, header, {"sheet": selected.title, "sheets": sheets[:20]}
        finally:
            workbook.close()
    except (zipfile.BadZipFile, ValueError, KeyError, InvalidFileException, OSError, SyntaxError) as exc:
        raise SourceError("无法读取工作簿，请检查 XLSX 文件") from exc


def _load(source, sheet, snapshot):
    if snapshot is not None:
        if source != "connected" or sheet or not isinstance(snapshot, online_table.Snapshot):
            raise SourceError("连接任务只允许分析本次在线表格，请使用 connected")
        return snapshot.records, [c["name"] for c in snapshot["columns"]], {"digest": snapshot["digest"]}
    if source == "connected":
        raise SourceError("当前任务没有连接表格，请指定工作区文件")
    suffix = Path(source).suffix.lower()
    if suffix not in {".xlsx", ".csv", ".json"} or sheet and suffix != ".xlsx":
        raise SourceError("只支持 CSV、JSON 数组和 XLSX，只有 XLSX 可以选择工作表")
    target = files.resolve_in_workspace(identity.workspace_id(), source)
    if not target.is_file():
        raise FileNotFoundError(source)
    with target.open("rb") as f:
        raw = f.read(online_table.MAX_BYTES + 1)
    if len(raw) > online_table.MAX_BYTES:
        raise SourceError("表格超过 2 MiB，请拆分文件")
    if suffix == ".xlsx":
        rows, names, meta = _workbook(raw, sheet)
        return rows, names, {**meta, "digest": hashlib.sha256(raw).hexdigest()}
    table = online_table.parse(raw, suffix[1:])
    return table.records, [c["name"] for c in table["columns"]], {"digest": table["digest"]}


def sources_unchanged(analysis):
    """Recheck both local inputs just before a dependent write."""
    for source in (analysis, analysis.get("join")):
        if source:
            try:
                target = files.resolve_in_workspace(identity.workspace_id(), source["source"])
                if not target.is_file():
                    return False
                with target.open("rb") as f:
                    digest = hashlib.sha256(f.read(online_table.MAX_BYTES + 1)).hexdigest()
            except (OSError, ValueError):
                return False
            if digest != source["digest"]:
                return False
    return True


def _columns(names, columns):
    missing = sorted(set(columns) - set(names))
    if missing:
        raise SourceError(f"未找到列 {missing}。可用列 {names}")


def _join(rows, names, spec):
    other, fields, meta = _load(spec.source, spec.sheet, None)
    _columns(names, [spec.left])
    _columns(fields, [spec.right])
    index = {}
    for row in other:
        key = row.get(spec.right)
        if not key or key in index:
            raise SourceError("右表关联键必须非空且唯一，防止重复计数")
        index[key] = row
    mapping = {k: "right." + k if k in names else k for k in fields if k != spec.right}
    if set(mapping.values()) & set(names) or len(set(mapping.values())) != len(mapping):
        raise SourceError("关联后列名冲突，请先重命名")
    merged = []
    unmatched = 0
    for row in rows:
        match = index.get(row.get(spec.left))
        if match is None:
            unmatched += 1
            if spec.how == "inner":
                continue
            match = {}
        merged.append({**row, **{dest: match.get(k, "") for k, dest in mapping.items()}})
    return merged, names + list(mapping.values()), dict(meta, source=spec.source, how=spec.how, left=spec.left, right=spec.right,
                                                       rowCount=len(other), unmatched=unmatched)


def _number(value, column):
    if len(value) > 40 or not online_table._NUMBER.fullmatch(value):
        raise SourceError(f"列 {column} 含空值或非规范数字，请检查数据或筛选有效行")
    return Decimal(value)


def _matches(row, cond):
    value = row.get(cond.column, "")
    if cond.op == "eq":
        return value == cond.value
    if cond.op == "ne":
        return value != cond.value
    if cond.op == "contains":
        return cond.value in value
    return _COMPARE[cond.op](_number(value, cond.column), _number(cond.value, cond.column))


def _metric(group, op, column):
    if op == "count":
        return len(group)
    values = [r.get(column, "") for r in group]
    if op == "distinct":
        return len(set(values) - {""})
    if op == "missing":
        return values.count("")
    numbers = [_number(v, column) for v in values]
    if op in ("max", "min"):
        return str((max if op == "max" else min)(numbers))
    total = sum(numbers, Decimal(0))
    if op == "avg":
        with localcontext() as ctx:
            ctx.prec = 34
            total /= len(group)
    return str(total)


def aggregate(source, sheet, group_by, metrics, filters, match_any, join, snapshot):
    rows, names, meta = _load(source, sheet, snapshot)
    meta.update(source=source, rowCount=len(rows))
    if join:
        if snapshot is not None:
            raise SourceError("在线连接任务不支持关联本地文件")
        rows, names, meta["join"] = _join(rows, names, join)
    operations = {}
    for metric in metrics:
        op, _, column = metric.partition(":")
        if metric != "count" and (op not in {"sum", "avg", "min", "max", "distinct", "missing"} or not column):
            raise SourceError("指标请用 count 或 sum:列名、avg:列名、min:列名、max:列名、distinct:列名、missing:列名")
        operations[metric] = (op, column)
    _columns(names, group_by + [c.column for c in filters] + [col for _, col in operations.values() if col])
    groups = {}
    matched = 0
    for row in rows:
        if filters and not (any if match_any else all)(_matches(row, c) for c in filters):
            continue
        matched += 1
        key = tuple(row.get(c, "") for c in group_by)
        if any(len(v) > 160 for v in key):
            raise SourceError("分组值过长，请使用简短的分类列")
        groups.setdefault(key, []).append(row)
        if len(groups) > 100:
            raise SourceError("超过 100 个分组，请减少分组列或缩小范围，未返回部分合计")
    with localcontext() as ctx:
        ctx.prec = 300
        result = [{"group": dict(zip(group_by, key)),
                   "metrics": {name: _metric(records, *args) for name, args in operations.items()}}
                  for key, records in groups.items()]
    output = dict(meta, ok=True, columns=names, matchedRows=matched, groups=result, groupBy=group_by, metrics=metrics,
                  filters=[c.model_dump() for c in filters], matchAny=match_any)
    if len(json.dumps(output, ensure_ascii=False)) > 24000:
        raise SourceError("结果过长，请减少列或分组，未返回截断数据")
    return output


@tool
async def analyze_table(source: str, sheet: str = "",
                        group_by: Annotated[list[str], Field(max_length=5)] = [],
                        metrics: Annotated[list[str], Field(min_length=1, max_length=10)] = ["count"],
                        filters: Annotated[list[Condition], Field(max_length=10)] = [],
                        match_any: bool = False, join: Join | None = None) -> dict:
    """Aggregate ALL rows of CSV, JSON, XLSX (sheet) or connected. Omit options to see columns.
    Metrics: count or sum:amount, avg:col, min:col, max:col, distinct:col, missing:col.
    Filters use AND unless match_any. Join a unique right key; duplicate names get right. prefix.
    """
    from ..background_runs import connected_data
    return await asyncio.to_thread(aggregate, source, sheet, group_by, metrics, filters,
                                   match_any, join, connected_data())
