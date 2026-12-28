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
