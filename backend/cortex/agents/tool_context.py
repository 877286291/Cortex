"""Select and describe tools for the model. The executor keeps the original tools."""
from __future__ import annotations

import re
import json
from functools import lru_cache
from typing import Literal

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.runnables import RunnableLambda
from langchain_core.tools import tool
from langchain_core.utils.function_calling import convert_to_openai_tool

from .thinking import post_tool_budget
from .tool_loop import finish_without_tools, stop_reason


@tool
def load_tools(group: Literal["files", "web", "state", "skills", "extensions", "all"] = "all") -> str:
    """Expose missing tools for this turn. Prefer a group. No action is executed."""
    return group


# Keep related operations together so a read, recovery and delivery need no routing turn.
_FILES = "read glob grep"
_EDIT = _FILES + " write edit present_files"
_CATALOG = {
    "files": set((_EDIT + " exec analyze_table compare_files").split()),
    "extensions": {"compare_files"},
    "web": {"webSearch", "fetchWeb", "exec"},
    "state": {"todo", "conversation_search", "userMemory", "project_search"},
    "skills": {"list_skills", "get_skill", "save_skill"},
}
_GROUPS = (
    ("compare_files", r"差异|对比|比较文件|\bdiff\b|compare files"),
    ("analyze_table", r"表格|分组|关联|透视表|工作表|数据分析|\b(?:csv|xlsx|excel|spreadsheet)\b"),
    (_FILES, r"@|[\w-]\.[a-z][a-z0-9]{0,9}(?![a-z0-9])|路径|文件|附件|目录|工作区|查找|读取|那份|表格|"
             r"\b(files?|workspace|folder|directory|read|find|search|attachments?)\b"),
    (_EDIT, r"新建|生成|保存|导出|创建|交付|写入|写到|写成|写进|放到|放在|调到|另存|落盘|备份|修改|改为|改成|替换|编辑|更新|合并|"
            r"\b(create|save|export|write|change|update|edit|replace|merge|deliver)\b"),
    ("calculator", r"计算|算出|合计|总[数额和]|汇总|剩|多少|统计|均值|比例|百分|[0-9]\s*[-+×÷*/^%]|"
                   r"\b(calculate|sum|average|total|how many|how much)\b"),
    ("unit calculator", r"单位|换算|转换成|英里|公里|摄氏|华氏|\b(units?|convert|miles?)\b"),
    ("date", r"日期|时间|时区|星期|周几|[今昨明后前]天|[上本下]周|\d+\s*[天日周年月]|\b(date|time|timezone|days?|weeks?|months?|years?)\b"),
    ("webSearch fetchWeb", r"search[-_ ]?pro|https?://|最新|新闻|天气|行情|网页|网站|页面|联网|网上|搜索|查一下|帮我查|查证|调研|研究|来源|官网|收费|免费|价格|版本|"
                 r"\b(web|website|online|latest|weather|news|research|sources?|search)\b"),
    ("conversation_search", r"历史|上次|之前|聊过|对话|刚才|聊天窗口|聊天记录|其他会话|\b(history|previous|conversation|earlier)\b"),
    ("userMemory", r"记忆|记住|忘掉|忘记|偏好|永久设|以后都|常用称呼|每次聊天|新会话|\b(remember|forget|memory|preferences?)\b"),
    ("todo", r"清单|待办|进度|多阶段|标[为成记].{0,8}(?:完成|进行中|待办)|\b(todo|checklist|tasks?)\b"),
    ("list_skills get_skill save_skill", r"技能|斜杠命令|斜杠指令|\b(skills?|slash commands?)\b"),
    ("planTask todo", r"路线图|规划|实施计划|\b(roadmap|plan)\b"),
    ("subtasks todo", r"并行|子任务|委派|分工|\b(parallel|delegat\w*|subtasks?)\b"),
    ("show_widget present_files", r"可视化|图表|绘图|画图|展示|卡片|\b(chart|visuali[sz]e|widget|diagram)\b"),
    ("browser exec show_widget " + _EDIT, r"浏览器|截屏|截图|点击|填表|下拉框|下拉菜单|(?:制作|开发|创建|设计|搭建|预览).{0,8}(?:网页|网站|页面)|\b(browser|screenshot|html)\b"),
    ("exec", r"(?<![a-z_])curl(?![a-z_])"),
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


_DISABLED = re.compile(r"(?:不要|不许|不准|禁止|不能|无需|勿|别|不得|不)(?:再|去|使用|进行)?(?:联网|上网|访问外网|网络搜索|搜索网络|查网)|"
                       r"离线回答|仅用本地|只用本地|\b(?:offline|no (?:web|internet)|(?:don't|do not|never) (?:browse|search|use the web))\b", re.I)
_ONLY = re.compile(
    r"(?:仅|只)(?:能|可|允许)?(?:查|用|根据|依据|限|参考|看|读|打开|从|访问|使用)|不得另|不要.{0,8}(?:追溯|访问|打开|搜索)|"
    r"\b(?:only (?:use|read|open|consult|check|this|these|the supplied)|(?:use|read|open|consult|check) only|do not follow|solely|exclusively)\b", re.I)


def web_scope(text):
    """None permits public URLs, an empty set means no web access."""
    if _DISABLED.search(text):
        return frozenset()
    # "Use only curl" limits the method, not the source.
    scope = re.sub(r"(?:(?:只|仅)(?:能|可|允许)?(?:使用|用)|only use|use only)\s*curl(?![a-z_])", "", text, flags=re.I)
    if _ONLY.search(_URL.sub("", scope)):
        urls = _URL.findall(text)
        if urls:
            return frozenset(u.rstrip(").,）") for u in urls)
    return None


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
            if not urls and not re.search(r"网页|联网|网址|书签|打开.{0,12}原文", text):
                names.difference_update({"webSearch", "fetchWeb"})
            if "日期" in text and not re.search(r"相差|天数|推算|换算|几天", text):
                names.discard("date")
    if urls and not _OPEN_SEARCH.search(text):
        names.discard("webSearch")
    # Skill prose often describes alternative workflows. Include named tools without
    # treating every example, incidental file type or command as a user request.
    if re.search(r"扩展工具|工具预设|tool presets|extensions", text, re.I):
        names.update(n for n in available if n.startswith("ext_"))
    explicit = text + "\n" + skill_note
    names.update(n for n in available if re.search(rf"(?<![a-z_]){re.escape(n)}(?![a-z_])", explicit, re.I))
    if not names.intersection(available):
        names.update(("read", "calculator", "webSearch", "fetchWeb"))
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


def _confirmed_edit(messages, text):
    """One successful exact edit already checked its original bytes before committing."""
    if (len(messages) < 2 or not isinstance(messages[-1], ToolMessage)
            or messages[-1].name != "edit" or messages[-1].status == "error"
            or isinstance(messages[-2], ToolMessage)
            or re.search(r"验证|校验|复核|确认|重读|再读|检查|核对|查看|备份|交付|下载|另存|"
                         r"读取|多个|逐个|批量|verify|check|read|inspect|backup|compare", text, re.I)):
        return False
    try:
        result = json.loads(messages[-1].content)
    except (TypeError, ValueError, RecursionError):
        return False
    return (isinstance(result, dict) and bool(result.get("artifactId")) and bool(result.get("path"))
            and result.get("replacements") == 1 and not result.get("error") and result.get("ok") is not False)


def _setting_done(messages, text):
    """Only end tool use for a single numeric setting with a committed exact replacement."""
    match = re.fullmatch(
        r"(?:请)?(?:把|将)?[^，。；、,;\n]{1,36}?(?:调到|改为|改成|设为|设置为)\s*(\d+)"
        r"(?:[，,](?:其他|其余)(?:不变|保持原样|保持不变))?(?:[，,]以磁盘现状为准)?[。.]?", text.strip())
    if not match or re.search(r"并|再|后|然后|同时|分别|和|以及|所有|全部|先|运行|执行|重启|如果|若|仅当|两处", text):
        return False
    calls = getattr(messages[-2], "tool_calls", [])
    if len(calls) != 1 or calls[0]["id"] != messages[-1].tool_call_id or calls[0]["name"] != "edit":
        return False
    args = calls[0]["args"]
    before = re.fullmatch(r"([\w.-]+\s*[:=]\s*)\d+", args.get("old_string", ""))
    if "磁盘现状" in text:
        if len(messages) < 3 or not isinstance(messages[-3], ToolMessage) or messages[-3].name != "read":
            return False
        try:
            page = json.loads(messages[-3].content)
        except (TypeError, ValueError, RecursionError):
            return False
        if (messages[-3].status == "error" or not isinstance(page, dict)
                or page.get("path") != args.get("path") or not page.get("content")):
            return False
    if (before and args.get("new_string") == before[1] + match[1]
            and args.get("path") == json.loads(messages[-1].content)["path"]):
        return f"已更新 `{args['path']}`，将 `{args['old_string']}` 改为 `{args['new_string']}`。"
    return False


def _delivery_receipt(messages, text, previous):
    """Close a single file handoff only for the exact archived revision."""
    if (not messages or not isinstance(messages[-1], ToolMessage) or messages[-1].name != "present_files"
            or re.search(r"解释|分析|总结|列出|告诉|说明|报告|原因|回复|检查|核对|验证|展示|对比|另外|然后|格式|多少|几项", text)):
        return
    writes = {}
    item = None
    try:
        for msg in reversed(messages):
            if isinstance(msg, HumanMessage):
                break
            if not isinstance(msg, ToolMessage):
                continue
            if msg.status == "error":
                return
            if msg.name not in {"write", "edit", "present_files"}:
                continue
            data = json.loads(msg.content)
            if data.get("error") or data.get("ok") is False or data.get("rejected"):
                return
            if msg.name == "present_files":
                if item or len(data["items"]) != 1:
                    return
                item = data["items"][0]
            elif msg is not messages[-1]:
                if data["path"] in writes:
                    return
                writes[data["path"]] = data["artifactId"]
        if not item or item.get("archiveError") or item["kind"] != "file" or not item.get("artifactId"):
            return
        target = item["target"]
        if (isinstance(previous, dict) and previous.get(target) == item["artifactId"] and not writes
                and re.search(r"下载|发给我|附件", text)):
            return f"已交付 `{target}`。"
        if not re.search(r"并用文件卡片交付|并以附件交付", text):
            return
        paths = set(re.findall(r"[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+", text))
        if paths == writes.keys() and writes.get(target) == item["artifactId"]:
            return "已更新 " + "、".join(f"`{path}`" for path in sorted(paths)) + f"，并交付 `{target}`。"
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        return


def routed_model(model, tools: list, text: str, skill_note: str = "", *, carry=(), report_from_context=False,
                 auto_budget=False, project_context=False, delivery_context=False, derived=None):
    """Return a LangGraph model selector and its matching, permission-scoped executor list."""
    names = selected_names(text, tools, skill_note)
    available = {t.name for t in tools}
    if _RESEARCH.search(text) and not _WRITE.search(_route_text(text)):
        carry = set(carry) - {"write", "edit", "present_files"}
    names.update(available.intersection(carry))
    if derived and not derived.target and len(derived.paths) == 1 and "read" in available:
        names = {"read"}
    if report_from_context and "write" in available:
        # This is an initial schema preference only. Expansion can still recover
        # missing sources or give the user a requested attachment.
        names = {"write"}
    if delivery_context and "present_files" in available:
        names = {"present_files"}
    if project_context:
        names = names.intersection({"calculator", "date", "unit"})
    registry = list(tools)
    if names != available:
        registry.append(load_tools)

    @lru_cache(maxsize=8)
    def bind(visible, budget=None):
        active = model
        if budget:
            active = model.model_copy(update={
                "reasoning_effort": None if budget == "off" else budget,
                "extra_body": {**(model.extra_body or {}), "chat_template_kwargs": {"enable_thinking": budget != "off"}},
            })
        schemas = [compact_schema(t) for t in tools if t.name in visible]
        if visible != available:
            schemas.append(compact_schema(load_tools))
        return active.bind_tools(schemas) if schemas else active

    def select(state, runtime):
        if select.final_only:
            return model
        reason = select.stop_reason or stop_reason(state["messages"], text)
        if reason:
            select.stop_reason = reason
            select.loop_stopped = True
            return finish_without_tools(model, reason)
        visible = names.copy()
        last = state["messages"][-1] if state["messages"] else None
        if (names != available and isinstance(last, ToolMessage) and last.name == "project_search"
                and last.status != "error" and isinstance(last.content, str)
                and not skill_note and not _OPEN_SEARCH.search(text) and not _WRITE.search(text)
                and not _URL.search(text) and not _named_sources(text)):
            try:
                evidence = json.loads(last.content)
            except (ValueError, RecursionError):
                evidence = None
            if isinstance(evidence, dict) and evidence.get("allIndexedText") and evidence.get("hits"):
                visible.difference_update({"read", "glob", "grep", "project_search"})
                select.complete_hits += 1
        if not skill_note:
            select.delivery_reply = _delivery_receipt(state["messages"], text, delivery_context)
            if select.delivery_reply:
                return RunnableLambda(lambda _: AIMessage(content=select.delivery_reply))
        edited = names != available and not skill_note and _confirmed_edit(state["messages"], text)
        if edited:
            select.setting_reply = _setting_done(state["messages"], text)
            if select.setting_reply:
                return RunnableLambda(lambda _: AIMessage(content=select.setting_reply))
            visible.difference_update({"read", "glob", "grep"})
        if derived and (derived.saved or (derived.verified and not derived.target)):
            return RunnableLambda(lambda _: AIMessage(content=derived.saved or derived.verified))
        budget = None
        if auto_budget and getattr(model, "reasoning_effort", None) in ("medium", "low"):
            budget = post_tool_budget(state["messages"], text)
            if budget == model.reasoning_effort:
                budget = None
            if budget:
                select.budget_changes += 1
        for message in reversed(state["messages"]):
            if isinstance(message, HumanMessage):
                break
            if (isinstance(message, ToolMessage) and message.name == load_tools.name
                    and message.status != "error"):
                group = str(message.content)
                if group == "all" or group not in _CATALOG:
                    return bind(frozenset(available), budget)
                if group == "extensions":
                    visible.update(n for n in available if n.startswith("ext_"))
                visible.update(available.intersection(_CATALOG[group]))
        return bind(frozenset(visible), budget)

    select.setting_reply = None
    select.delivery_reply = None
    select.complete_hits = 0
    select.budget_changes = 0
    select.final_only = False
    select.stop_reason = None
    select.loop_stopped = False
    return select, registry
