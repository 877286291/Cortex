"""Follow-up routing and evidence checks for explicit side-effect requests."""
from __future__ import annotations

import json
import re

from .. import stores

_SWITCH = re.compile(r"换个?话题|另一个问题|新问题|忽略前面|\b(new topic|start over|unrelated)\b", re.I)
_FILE = re.compile(r"文件|目录|磁盘|源表|[\w-]\.[a-z][a-z0-9]{0,9}(?![a-z0-9])|\bfile\b", re.I)
_CHANGE = re.compile(
    r"(?:更新|修改|新建|创建|保存)(?!(?:的|时间|日期|先后|顺序|记录|历史|者|人|于))|"
    r"写入|改为|改成|替换|调到|放到|放在|另存|备份|导出|"
    r"\b(save|write|replace|edit|update|overwrite|create)\b", re.I)
_TODO = re.compile(r"待办|清单|\b(todo|checklist)\b", re.I)
_STATUS = re.compile(r"标[成记为]|设为|划掉|勾选|添加|新增|追加|移除|删除|建一份|\b(mark|check off|remove|add)\b", re.I)
_HISTORY = re.compile(r"另一个聊天|聊天记录|其他会话|以往的对话|\b(past chats?|previous conversations?)\b", re.I)
_WEB = re.compile(r"(?:打开|查看|访问).{0,18}(?:原文|链接|网址|网页)|\bopen (?:the )?(?:url|link|page)", re.I)
_FRESH = re.compile(r"重读|重新.{0,6}读|重新加载|磁盘现状|刚[刚才]?(?:补录|修改|变更)|\bre-?read\b", re.I)
_EXPLAIN = re.compile(r"^(?:如何|怎样|怎么|假如|如果|解释|翻译|示例|演示|how (?:can|do|to)|explain)|"
                      r"(?:不要|无需|禁止|不能|别)(?:实际|真的)?(?:写入|修改|更新|保存|操作)|只(?:说明|解释|给出建议|读不写)|"
                      r"\b(don't|do not|without changing|dry run)\b", re.I)
_CLAIM = re.compile(r"已(?:经|完成|成功|更新|修改|保存|写入|创建|标|建|将|为|把|重新|附|设|替换|记录|记住)|"
                    r"完成了|更新成功|全部完成|修改完毕|保存完毕|写入成功|^完成[。！!]*$|\b(done|saved|written|updated|created|completed)\b", re.I)


_READ_ONLY = re.compile(
    r"只读(?!取)|只(?:查看|检查|分析|核对|读取)|仅读取|先不动|"
    r"(?:不要|不准|不得|禁止|不可|无需|别|不)(?:再|做任何|进行任何|做|进行)?(?:改动|改写|动|改|修改|写入|写|编辑|覆盖|删除|更新|保存|生成|创建|新建)|"
    r"\b(?:read[- ]only|do not (?:edit|modify|write|change|touch)|without (?:editing|modifying|changing))\b", re.I)
_DELIVERY = re.compile(r"交付|发给我|给我下载|提供下载|可下载|作为附件|文件卡片|\b(?:deliver|send me|attach)\b", re.I)
_READ_TOOLS = frozenset(("read", "glob", "grep", "present_files", "askUserQuestion", "calculator",
                         "date", "unit", "project_search", "conversation_search", "fetchWeb",
                         "webSearch", "domain_search", "list_skills", "get_skill"))


def read_only_turn(text):
    """A separate requested mutation (e.g. write a report but preserve inputs) is not delivery-only."""
    denied = _READ_ONLY.search(text)
    if not denied and not _DELIVERY.search(text):
        return False
    positive = _READ_ONLY.sub("", text)
    if re.search(r"只读模式|只读操作|禁止(?:任何|一切)?写入|不得改动任何文件|不要做任何修改|\bread[- ]only\b", text, re.I):
        return True
    if _CHANGE.search(positive) or re.search(r"整理成|写成|写到|生成|制作|合并|重算|删除|追加|转换|打包|"
                                             r"\b(?:generate|merge|convert|delete|append|build)\b", positive, re.I):
        return False
    return True


def scoped_tools(tools, read_only):
    # Filter the executor registry before dynamic loading, not just advertised schemas.
    return [t for t in tools if t.name in _READ_TOOLS] if read_only else tools


def recent_tools(uid, thread_id, text, last_files=None):
    """Only names, from the last two assistant turns in the same workspace."""
    if not uid or not thread_id or _SWITCH.search(text):
        return set()
    turns = stores.thread_turns(uid, thread_id, limit=4)
    if last_files is not None and turns and turns[-1]["role"] == "assistant":
        for event in turns[-1].get("deliveries", []):
            if event.get("name") not in {"write", "edit"}:
                continue
            try:
                result = json.loads(event["content"])
                if result.get("artifactId") and result.get("path"):
                    last_files[result["path"]] = result["artifactId"]
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
    names = set()
    for turn in reversed(turns):
        if turn["role"] == "user" and _SWITCH.search(turn["text"]):
            break
        tools = turn.get("usedTools")
        if isinstance(tools, list):
            names.update(t for t in tools if isinstance(t, str))
    return names - {"load_tools", "askUserQuestion", "exec"}


class TurnCheck:
    """A successful tool result is required before reporting an action as complete."""

    def __init__(self, text: str, recent: set[str], compressed: bool):
        self.read_only = read_only_turn(text)
        self.used = set()
        self.read_paths = set()
        self.min_reads = 2 if re.search(r"两[份个张]|\bboth\b", text, re.I) else 1
        self.carry = set(recent)
        self.pending = {}
        self.plan_allowed = not re.search(r"只(?:列|给|报|答|要|回复|输出)|仅(?:返回|给|答)|不解释|只回答|\bonly\b", text, re.I)
        self.attempted = False
        self.rejected = False
        if compressed or _HISTORY.search(text):
            self.carry.add("conversation_search")
        if recent & {"read", "edit", "write"}:
            self.carry.update(("read", "edit", "write", "present_files"))
        if _EXPLAIN.search(text.strip()):
            return
        if _WEB.search(text):
            self.pending["fetchWeb"] = "从当前原文核实，若地址来自索引或书签，先重新读取索引以确定正确地址"
        if _HISTORY.search(text):
            self.pending["conversation_search"] = "检索相关聊天记录，优先使用引号内的短语"
        todo = _TODO.search(text) or ("todo" in recent and _STATUS.search(text))
        if todo and (_STATUS.search(text) or _CHANGE.search(text)):
            self.pending["todo"] = "用 todo 实际改变清单状态，不要执行清单里的任务"
        elif _CHANGE.search(re.sub(r"(?:不得|不准|勿|不)(?:修改|改动|编辑|写入|更新|保存)", "", text)) and (_FILE.search(text) or (
                recent & {"read", "edit", "write"} and "fetchWeb" not in self.pending)):
            self.pending["write"] = "按要求使用 write 或 edit 修改目标文件"
        if _FRESH.search(text) and ("write" in self.pending or _FILE.search(text)):
            self.pending["read"] = "重新读取当前源数据，不能沿用先前数值"
        if re.search(r"用文件卡片交付|可下载的形式|提供下载|send (?:me )?the file", text, re.I):
            self.pending["present_files"] = "用 present_files 交付成果"
        if re.search(r"请记住|帮我记住|永久设|记到长期记忆|\bremember (?:my|that)\b", text, re.I):
            self.pending["userMemory"] = "使用 userMemory 保存明确要求长期保留的信息"
        if self.read_only:
            self.carry.intersection_update(_READ_TOOLS)
            self.pending = {k: v for k, v in self.pending.items() if k in _READ_TOOLS}
        self.carry.update(self.pending)
        if "write" in self.pending:
            self.carry.update(("read", "edit"))

    def safe_plan(self, text):
        # Only show a short future action alongside its actual tool call.
        return (self.plan_allowed and len(text) <= 100 and not _CLAIM.search(text)
                and re.fullmatch(r"(?:我(?:会|将|先|打算)|先|接下来|I(?:'ll| will) )[^。！？!?\n]+[。.！!]?",
                                 text.strip(), re.I)
                and not re.search(r"已|成功|完毕|完成了|结果是|确认了|\b(?:done|completed|verified)\b", text, re.I))

    def note(self):
        if not self.pending:
            return ""
        note = "\n\n本轮核验（限授权范围，信息不足先澄清）：" + "；".join(self.pending.values()) + "。"
        if self.plan_allowed:
            note += "多步操作可先用一句“我先…”说明具体核对项，随即调用工具。"
        return note

    def observe(self, name, data, error):
        # Never replay an attempted mutation or bypass an approval denial.
        if name in {"write", "edit", "exec", "subtasks", "save_skill", "askUserQuestion"} or (
                name in {"todo", "userMemory"} and data.get("action") != "list"):
            self.attempted = True
        if data.get("rejected"):
            self.rejected = True
        if error or data.get("error") or data.get("ok") is False or self.rejected:
            return
        if name and name != "load_tools":
            self.used.add(name)
        if name in {"todo", "userMemory"}:
            if data.get("ok") and data.get("action") in {"create", "add", "update", "remove", "save", "delete"}:
                self.pending.pop(name, None)
        elif name in {"write", "edit"} and data.get("path") and "read" not in self.pending:
            self.pending.pop("write", None)
        elif name == "present_files" and data.get("items") and not any(
                item.get("archiveError") for item in data["items"]):
            self.pending.pop(name, None)
        elif name == "read" and "content" in data and data.get("path"):
            self.read_paths.add(data["path"])
            if len(self.read_paths) >= self.min_reads:
                self.pending.pop(name, None)
        elif name == "fetchWeb" and data.get("ok") and data.get("content"):
            self.pending.pop(name, None)
        elif name == "conversation_search" and "hits" in data:
            self.pending.pop(name, None)

    def unsupported(self, text):
        if not self.pending or not text.strip():
            return False
        if _CLAIM.search(text):
            return True
        if re.search(r"[?？]|无法|失败|缺少|不能|未能|未找到|请提供|需要确认|cannot|failed|unable", text, re.I):
            return False
        return bool(self.pending.keys() & {"fetchWeb", "conversation_search", "todo", "read"})
