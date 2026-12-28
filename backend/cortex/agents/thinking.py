"""Resolve the composer's automatic setting locally, without a routing model."""
from __future__ import annotations

import re

# Prefer reasoning on mixed requests. The fast path is limited to short, routine
# lookups, formatting and checklist maintenance, never selected just by length.
_COMPLEX = re.compile(
    r"分析|推理|论证|证明|推导|排查|诊断|调研|研究|审查|评审|重构|架构|风险|策略|方案|"
    r"刚才|此前|前面|上一?[轮次]|那份|先前|继续|限字|字数|不超过|最多.{0,6}字|"
    r"\b(previous|earlier|follow[- ]?up|continue|at most|word limit)\b|"
    r"多步|并行|子任务|规划|设计|为什么|解释|优化|复杂|深入|仔细|核实|核对|"
    r"\b(analy[sz]e|prove|reason|debug|review|refactor|design|research|explain|why|audit|subtasks)\b", re.I)
_REASON = re.compile(
    r"计算|统计|汇总|换算|合并|相差|之后|之前|多少|百分|比例|增长|对比|比较|计划|脚本|编程|"
    r"修改|删除|写入|覆盖|运行|执行|安装|还原|备份|[0-9]\s*[+\-×*/÷^]\s*[0-9]|"
    r"\b(calculate|compare|convert|sum|total|merge|edit|delete|run|install|plan|code|write)\b", re.I)
_ROUTINE = re.compile(
    r"待办清单|任务清单|你好|早上好|谢谢|星期几|周几|列出|读取|找出|查询|查一下|提取|改写|翻译|转成|转换为|"
    r"\b(todo|hello|thanks|list|read|lookup|extract|rewrite|translate|format)\b", re.I)


def resolve_thinking(enable: bool | None, effort: str | None, text: str,
                     *, context_chars: int = 0) -> tuple[bool | None, str | None]:
    """Keep manual choices and the no-setting provider default intact."""
    if enable is False:
        return False, None
    if effort != "auto":
        return enable, effort
    text = text.strip()
    if (not text or len(text) > 400 or context_chars > 8000 or text.startswith("/")
            or _COMPLEX.search(text)):
        return True, "medium"
    if len(text) <= 140 and context_chars <= 2000:
        # A negative instruction like "不要执行" does not request execution.
        if _ROUTINE.search(text) and not _REASON.search(text.replace("不要执行", "")):
            return False, None
    return True, "low"


def post_tool_budget(messages, text):
    """Reduce only successful, bounded follow-ups. Return None to retain the initial effort."""
    import json
    from langchain_core.messages import ToolMessage

    batch = []
    for msg in reversed(messages):
        if not isinstance(msg, ToolMessage):
            break
        if msg.status == "error" or not isinstance(msg.content, str):
            return None
        try:
            data = json.loads(msg.content)
        except (ValueError, RecursionError):
            return None
        if (not isinstance(data, dict) or data.get("error") or data.get("ok") is False
                or data.get("rejected") or data.get("degraded") or data.get("notice")):
            return None
        batch.append((msg.name, data))
    if not batch or re.search(r"深入|详细推导|证明|逐步解释|审计|复杂|debug|in depth", text, re.I):
        return None
    names = {name for name, _ in batch}
    # Bound the formatting pass only when every explicitly named JSON field
    # already has a tool value. Leave deductions and partial calculations alone.
    if (names == {"calculator"} and len(batch) == 1 and re.search(r"返回\s*JSON", text, re.I)
            and not re.search(r"说明|解释|过程|推导|分析|证明", text)):
        fields = re.findall(r"\b([a-zA-Z_]\w*?)\s+为", text)
        results = batch[0][1].get("results")
        if len(fields) >= 2 and isinstance(results, dict) and all(k in results for k in fields):
            return "off"
    if names == {"project_search"} and all(d.get("allIndexedText") and d.get("hits") for _, d in batch):
        if re.search(r"计算|推理|分析|对比|选择|合并|calculate|analy[sz]e|compare", text, re.I):
            return None
        # Short complete primary texts fit in one extraction pass, including citations.
        hits = [h for _, d in batch for h in d["hits"]]
        if (len(hits) <= 4 and all(isinstance(h, dict) and h.get("url") and h.get("text") for h in hits)
                and sum(len(h["text"]) for h in hits) <= 1600):
            return "off"
        return "low"
    if names <= {"present_files", "todo", "write", "edit"}:
        for name, data in batch:
            if name == "present_files" and (not data.get("items") or any(
                    item.get("archiveError") for item in data["items"])):
                return None
            if name in {"write", "edit"} and not data.get("path"):
                return None
            if name == "todo" and not data.get("ok"):
                return None
        if not re.search(r"解释|分析|对比|比较|原因|计算|证明|推理|analy[sz]e|compare|explain", text, re.I):
            return "off"
    if names == {"read"} and any(d.get("groupSum") for _, d in batch):
        return "off"
    if names <= {"fetchWeb", "read"} and "fetchWeb" in names and all(
            d.get("content") and not d.get("truncated") for _, d in batch):
        if not re.search(r"计算|推理|分析|规则|对比|选择|合并|calculate|analy[sz]e|compare|rules?", text, re.I):
            if (re.search(r"标题|作者|日期|发布年月|创建时间|created|author|status", text, re.I)
                    and sum(len(d["content"]) for _, d in batch) <= 8000):
                return "off"
            return "low"
    return None
