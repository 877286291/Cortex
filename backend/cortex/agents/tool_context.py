"""Select and describe tools for the model. The executor keeps the original tools."""
from __future__ import annotations

import re
from functools import lru_cache
from typing import Literal

from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import tool
from langchain_core.utils.function_calling import convert_to_openai_tool

from .tool_loop import finish_without_tools, stop_reason


@tool
def load_tools(group: Literal["files", "web", "state", "skills", "all"] = "all") -> str:
    """Expose missing tools for this turn. Prefer a group. No action is executed."""
    return group


# Keep related operations together so a read, recovery and delivery need no routing turn.
_FILES = "read glob grep"
_EDIT = _FILES + " write edit present_files"
_CATALOG = {
    "files": set((_EDIT + " exec").split()),
    "web": {"webSearch", "fetchWeb", "browser", "domain_search", "researchTask"},
    "state": {"todo", "conversation_search", "userMemory", "project_search"},
    "skills": {"list_skills", "get_skill", "save_skill"},
}
_GROUPS = (
    (_FILES, r"@|[\w-]\.[a-z][a-z0-9]{0,9}(?![a-z0-9])|路径|文件|附件|目录|工作区|查找|读取|那份|表格|"
             r"\b(files?|workspace|folder|directory|read|find|search|attachments?)\b"),
    (_EDIT, r"新建|生成|保存|导出|创建|交付|写入|写到|写成|写进|放到|放在|调到|另存|落盘|备份|修改|改为|改成|替换|编辑|更新|合并|"
            r"\b(create|save|export|write|change|update|edit|replace|merge|deliver)\b"),
    ("calculator", r"计算|算出|合计|总[数额和]|汇总|剩|多少|统计|均值|比例|百分|[0-9]\s*[-+×÷*/^%]|"
                   r"\b(calculate|sum|average|total|how many|how much)\b"),
    ("unit calculator", r"单位|换算|转换成|英里|公里|摄氏|华氏|\b(units?|convert|miles?)\b"),
    ("date", r"日期|时间|时区|星期|周几|[今昨明后前]天|[上本下]周|\d+\s*[天日周年月]|\b(date|time|timezone|days?|weeks?|months?|years?)\b"),
    ("webSearch fetchWeb domain_search researchTask", r"https?://|最新|新闻|天气|行情|联网|网上|搜索|调研|研究|来源|"
                                                    r"\b(web|online|latest|weather|news|research|sources?|search)\b"),
    ("conversation_search", r"历史|上次|之前|聊过|对话|刚才|聊天窗口|聊天记录|其他会话|\b(history|previous|conversation|earlier)\b"),
    ("userMemory", r"记忆|记住|忘掉|忘记|偏好|永久设|以后都|常用称呼|每次聊天|新会话|\b(remember|forget|memory|preferences?)\b"),
    ("todo", r"清单|待办|进度|多阶段|标[为成记].{0,8}(?:完成|进行中|待办)|\b(todo|checklist|tasks?)\b"),
    ("list_skills get_skill save_skill", r"技能|斜杠命令|斜杠指令|\b(skills?|slash commands?)\b"),
    ("planTask todo", r"路线图|规划|实施计划|\b(roadmap|plan)\b"),
    ("subtasks researchTask todo", r"并行|子任务|委派|分工|\b(parallel|delegat\w*|subtasks?)\b"),
    ("show_widget present_files", r"可视化|图表|绘图|画图|展示|卡片|\b(chart|visuali[sz]e|widget|diagram)\b"),
    ("browser exec show_widget " + _EDIT, r"浏览器|网页|网站|截屏|截图|页面|\b(browser|website|screenshot|html)\b"),
    ("exec todo " + _EDIT, r"命令(?!名)|终端|运行|执行|测试|脚本|代码|安装|重构|修复|开发|部署|删除|批量|"
                          r"\b(run|shell|test|script|code|install|debug|fix|build|deploy|git|python|delete)\b"),
    ("fetchWeb read", r"书签|打开.{0,14}原文|网址|链接|\b(bookmarks?|links?|urls?)\b"),
    ("present_files", r"下载|发给我|可打开|\bdownload\b"),
    ("askUserQuestion", r"询问|先问|问我|让我选|确认后|\b(ask|confirm|clarify)\b"),
)
_RULES = [(names.split(), re.compile(pattern, re.I)) for names, pattern in _GROUPS]


_URL = re.compile(r"https?://[^\s<>，。；、！？]+", re.I)
_RESEARCH = re.compile(r"原文|核实|核查|调研|项目资料|知识库|书签|多源|查证|\bresearch\b", re.I)
_OPEN_SEARCH = re.compile(r"搜索|全网|另找|其他来源|最新消息|\b(?:search|browse)\b", re.I)
_NO_MUTATION = re.compile(r"(?:不可|不要|禁止|不得|不准|无需|不能)(?:使用|用)?(?:修改|改动|并行(?:或用脚本)?|脚本|写入|执行)")
_WRITE = re.compile(r"写入|保存|导出|修改|创建|新建|更新|替换|交付|下载|生成|编辑|备份|另存|\b(?:save|write|edit)\b", re.I)


def _named_sources(text):
    """Explicit documents can be read directly. Discovery still uses the full catalog."""
    if _OPEN_SEARCH.search(text) or re.search(r"查找|寻找|目录|遍历|所有文件|通配|搜索|匹配|[*?]|\b(?:find|locate|list files)\b", text, re.I):
        return False
    return bool(re.search(r"[\w-]+\.(?:txt|md|csv|json|pdf|html?|docx?|xlsx?)(?![a-z0-9])", _URL.sub(" ", text), re.I))


def research_note(text):
    if not _RESEARCH.search(text):
        return ""
    note = ("\n对指定来源，独立的 read 和 fetchWeb 同批并行。项目检索命中充分时直接引用，"
            "只补缺失信息。紧凑列出要求的字段、依据和结论，不重复摘要或过程。")
    if _named_sources(text):
        note += "首批直接 read 点名的源文件，每份一次，路径失败再查找。"
    elif _URL.search(text) and not _OPEN_SEARCH.search(text):
        note += "首批直接 fetchWeb 各指定网址。"
    if re.search(r"作者|Created|创建日期|发布年月|\bauthor\b", text, re.I):
        note += "只查文首元数据时 fetchWeb 先取 maxChars=2400，不足再扩大。"
    return note


def _route_text(text):
    # URL paths, negative instructions and date templates are not operations.
    text = _URL.sub(" ", text)
    text = re.sub(r"YYYY-MM(?:-DD)?", "", text, flags=re.I)
    text = re.sub(r"创建(?=日期|时间|年月)|(?:只用|仅用)(?:这些|上述|以下)页面", "", text)
    return _NO_MUTATION.sub("", text)


def selected_names(text: str, tools, skill_note: str = "") -> set[str]:
    """Only advertise tools from this workspace or worker's registry."""
    available = {t.name for t in tools}
    if not text.strip() or re.fullmatch(r"(继续|接着做|再试一次|continue|retry)[。.!！ ]*", text.strip(), re.I):
        return available
    raw = text
    text = _route_text(text.replace("不需要执行", ""))
    names = {"project_search"}
    urls = bool(_URL.search(raw))
    if urls:
        names.add("fetchWeb")
    for group, pattern in _RULES:
        if pattern.search(text):
            names.update(group)
    if _RESEARCH.search(text) and not _OPEN_SEARCH.search(text):
        project = "project_search" in available and re.search(r"项目|知识库|制度", text)
        local = "本地" in text and re.search(r"[.][A-Za-z0-9]{1,8}", text)
        if _named_sources(text):
            names.add("read")
            names.difference_update({"glob", "grep"})
        if urls or local or project:
            if "清单" in text and not re.search(r"待办|进度|任务|标记", text):
                names.discard("todo")
            names.difference_update({"researchTask", "domain_search", "webSearch"})
            if not urls and not re.search(r"网页|联网|网址|书签|打开.{0,12}原文", text):
                names.discard("fetchWeb")
            if "日期" in text and not re.search(r"相差|天数|推算|换算|几天", text):
                names.discard("date")
    # Skill prose often describes alternative workflows. Include named tools without
    # treating every example, incidental file type or command as a user request.
    explicit = text + "\n" + skill_note
    names.update(n for n in available if re.search(rf"(?<![a-z_]){re.escape(n)}(?![a-z_])", explicit, re.I))
    if not names.intersection(available):
        names.update(("read", "calculator", "webSearch"))
    return names & available


# These tools have long argument docstrings. Keep the constraints missing from their JSON types.
_SHORT = {
    "read": "Read a relative path. Lines start at offset (1-based), up to limit lines.",
    "write": "Create or overwrite a relative path with complete content. Creates parent directories.",
    "edit": "Replace exact, unique old_string after reading the file. replace_all changes every match.",
    "glob": "Find relative paths by glob, e.g. src/**/*.py.",
    "grep": "Search by regex. Optional relative dir and include glob. Up to 200 matches.",
    "unit": "Convert length, mass, area, volume, data, speed, time, energy or temperature. Use unit abbreviations.",
    "calculator": "Decimal + - * / % ^, (), ceil, floor. Combine steps in ONE expression: x=2*3;y=ceil(x/4).",
    "conversation_search": "Recall past messages by a short distinctive phrase. If empty, try fewer words. Max 50.",
}


def _compact(schema):
    # Traverse schema nodes, never filter user-visible property names such as 'title'.
    result = {k: v for k, v in schema.items() if k != "title" and v is not None}
    if "properties" in result:
        result["properties"] = {k: _compact(v) for k, v in result["properties"].items()}
    if "items" in result:
        result["items"] = _compact(result["items"])
    if "anyOf" in result:
        choices = [_compact(v) for v in result.pop("anyOf")]
        if schema.get("default", ...) is None and len(choices) == 2 and {"type": "null"} in choices:
            # Optional arguments can be omitted. Runtime still accepts explicit nulls.
            result.update(next(v for v in choices if v != {"type": "null"}))
        else:
            result["anyOf"] = choices
    return result


def compact_schema(t):
    function = convert_to_openai_tool(t)["function"]
    description = _SHORT.get(t.name, " ".join(function["description"].split()))
    return {"type": "function", "function": {**function, "description": description,
                                             "parameters": _compact(function["parameters"])}}


def routed_model(model, tools: list, text: str, skill_note: str = "", *, carry=(), report_from_context=False):
    """Return a LangGraph model selector and its matching, permission-scoped executor list."""
    names = selected_names(text, tools, skill_note)
    available = {t.name for t in tools}
    if _RESEARCH.search(text) and not _WRITE.search(_route_text(text)):
        carry = set(carry) - {"write", "edit", "present_files"}
    names.update(available.intersection(carry))
    if report_from_context and "write" in available:
        # This is an initial schema preference only. Expansion can still recover
        # missing sources or give the user a requested attachment.
        names = {"write"}
    registry = list(tools)
    if names != available:
        registry.append(load_tools)

    @lru_cache(maxsize=8)
    def bind(visible):
        schemas = [compact_schema(t) for t in tools if t.name in visible]
        if visible != available:
            schemas.append(compact_schema(load_tools))
        return model.bind_tools(schemas) if schemas else model

    def select(state, runtime):
        if select.final_only:
            return model
        reason = select.stop_reason or stop_reason(state["messages"], text)
        if reason:
            select.stop_reason = reason
            select.loop_stopped = True
            return finish_without_tools(model, reason)
        visible = names.copy()
        for message in reversed(state["messages"]):
            if isinstance(message, HumanMessage):
                break
            if (isinstance(message, ToolMessage) and message.name == load_tools.name
                    and message.status != "error"):
                group = str(message.content)
                if group == "all" or group not in _CATALOG:
                    return bind(frozenset(available))
                visible.update(available.intersection(_CATALOG[group]))
        return bind(frozenset(visible))

    select.final_only = False
    select.stop_reason = None
    select.loop_stopped = False
    return select, registry
