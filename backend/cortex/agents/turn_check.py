"""Follow-up routing and evidence checks for explicit side-effect requests."""
from __future__ import annotations

import json
import re

from .. import stores
from .acceptance import review_batch, reviewer_notes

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
_READ_TOOLS = frozenset(("compare_files", "analyze_table", "read", "glob", "grep", "present_files", "askUserQuestion", "calculator",
                         "date", "unit", "project_search", "conversation_search", "fetchWeb", "webSearch",
                         "list_skills", "get_skill"))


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
    return [t for t in tools if t.name in _READ_TOOLS or
            (t.metadata or {}).get("presetOf") in _READ_TOOLS] if read_only else tools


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


# Only bind explicit verb + path lists. A source file elsewhere in the
# sentence is not evidence of an output requirement.
_PATH = r"(?:[\w-]+/)*[\w.-]+?\.[a-zA-Z][a-zA-Z0-9]{0,9}(?![a-zA-Z0-9_.-])"
_TARGETS = re.compile(
    r"(?P<verb>创建|新建|生成|另存为|写入|修改|更新|保存为?|导出|交付|提供下载|\b(?:create|generate|write|update|edit|deliver)\b)"
    r"\s*(?:文件|到|为|to\b)?\s*"
    rf"(?P<paths>[`「\"]?{_PATH}[`」\"]?(?:\s*(?:和|与|及|、|,|，|and\b)\s*[`「\"]?{_PATH}[`」\"]?)*)",
    re.I,
)


def named_targets(text):
    targets = {"write": set(), "present_files": set()}
    for match in _TARGETS.finditer(text):
        if re.search(r"(?:不要|禁止|不|勿|无需|do not)\s*$", text[:match.start()], re.I):
            continue
        key = "present_files" if match["verb"].lower() in {"交付", "提供下载", "deliver"} else "write"
        paths = match["paths"]
        for path in re.finditer(r"(?:^|和|与|及|、|,|，|and\b)\s*[`「\"]?(" + _PATH + ")", paths, re.I):
            targets[key].add(path[1])
    return targets


_CHECK = (r"(?:(?:python3? -m )?pytest|(?:npm|pnpm|yarn|bun) (?:run )?(?:test|build|lint|typecheck)|"
          r"go test|cargo (?:test|build|check)|ruff check|mvn test|gradle test)")
_COMMAND = re.compile(
    rf"(?:`({_CHECK}(?: [\w./:=@-]+)*)`|"
    rf"({_CHECK}(?: (?!and\b|then\b|please\b|report\b)[a-zA-Z0-9_./:=@-]+)*))"
    r"(?=\s*(?:$|[，,。、；;！!\n]|\.(?:\s|$)|[\u4e00-\u9fff]|and\b|then\b))", re.I)
_TEST = re.compile(r"(?:(?:python3? -m )?(?:pytest|unittest)|(?:npm|pnpm|yarn|bun) (?:run )?test|"
                   r"(?:go|cargo|mvn|gradle|make) test|node --test)(?: [\w./:=@-]+)*")


def requested_checks(text):
    """Recognize explicit test/build commands, never synthesize shell commands from prose."""
    commands = set()
    for verb in re.finditer(r"(?:运行|执行|跑一下|\brun\b)\s*[:：]?\s*", text, re.I):
        if re.search(r"(?:不必|别|勿|不|不用|无需|不需要|禁止|跳过|无需实际|never)\s*$",
                     text[:verb.start()], re.I):
            continue
        rest = text[verb.end():]
        while match := _COMMAND.match(rest):
            commands.add(match[1] or match[2])
            rest = re.sub(r"^\s*(?:和|与|、|,|，|以及|并|and\b)\s*", "", rest[match.end():], flags=re.I)
    return commands


class TurnCheck:
    """A successful tool result is required before reporting an action as complete."""

    def __init__(self, text: str, recent: set[str], compressed: bool):
        self.targets = {}
        self.versions = {}
        self.delivery_failed = False
        self.receipts = {"write": set(), "present_files": set()}
        self.verified_paths = []
        self.reviewer_notes = ""
        self.read_only = read_only_turn(text)
        self.used = set()
        self.read_paths = set()
        self.min_reads = 2 if re.search(r"两[份个张]|\bboth\b", text, re.I) else 1
        self.carry = set(recent)
        self.pending = {}
        self.plan_allowed = not re.search(r"只(?:列|给|报|答|要|回复|输出)|仅(?:返回|给|答)|不解释|只回答|\bonly\b", text, re.I)
        self.failed_commands = set()
        self.attempted_commands = set()
        self.commands = set()
        self.test_requested = False
        self.memory_action = None
        self.browser_action = None
        self.verify_page = False
        self.expected_text = ""
        self.interacted = False
        self.passed = set()
        self.attempted = False
        self.rejected = False
        if compressed or _HISTORY.search(text):
            self.carry.add("conversation_search")
        if recent & {"read", "edit", "write"}:
            self.carry.update(("read", "edit", "write", "present_files"))
        if _EXPLAIN.search(text.strip()):
            return
        if _WEB.search(text):
            self.carry.add("fetchWeb")
        if _HISTORY.search(text):
            self.pending["conversation_search"] = "检索相关聊天记录，优先使用引号内的短语"
        todo = _TODO.search(text) or ("todo" in recent and _STATUS.search(text))
        if todo and (_STATUS.search(text) or _CHANGE.search(text)):
            self.pending["todo"] = "用 todo 实际改变清单状态，不要执行清单里的任务"
        named = named_targets(text)
        if named["write"] or _CHANGE.search(re.sub(r"(?:不得|不准|勿|不)(?:修改|改动|编辑|写入|更新|保存)", "", text)) and (_FILE.search(text) or (
                recent & {"read", "edit", "write"} and not _WEB.search(text))):
            self.pending["write"] = "按要求使用 write 或 edit 修改目标文件"
        if _FRESH.search(text) and ("write" in self.pending or _FILE.search(text)):
            self.pending["read"] = "重新读取当前源数据，不能沿用先前数值"
        if named["present_files"] or re.search(r"用文件卡片交付|可下载的形式|提供下载|send (?:me )?the file", text, re.I):
            self.pending["present_files"] = "用 present_files 交付成果"
        if not re.search(r"(?:不|不要|无需|禁止|别)(?:再)?(?:删除|修改|记住|保存)|do not|don't", text, re.I):
            if re.search(r"(?:删除|移除|清除)(?:我的)?(?:长期)?记忆中|从(?:长期)?记忆中(?:删除|移除|清除)", text):
                self.memory_action = "delete"
                self.pending["userMemory"] = "使用 userMemory 删除指定的长期记忆"
            elif re.search(r"请记住|帮我记住|永久设|记到长期记忆|长期记忆中的?.{1,30}(?:改为|改成|更新为)|"
                           r"\bremember (?:my|that)\b", text, re.I):
                self.memory_action = "save"
                self.pending["userMemory"] = "使用 userMemory 保存明确要求长期保留的信息"
        if not self.read_only and not re.search(r"不用|无需|禁止|不要|do not|don't", text, re.I):
            if re.search(r"(?<!可)点击|单击|\bclick\b", text, re.I):
                self.browser_action = "click"
            elif re.search(r"下拉(?:框|菜单).*(?:选中|选择)|选择.*下拉(?:框|菜单)", text):
                self.browser_action = "select"
            elif re.search(r"(?:浏览器|页面|表单).*(?:输入|填写)", text):
                self.browser_action = "type"
            if self.browser_action:
                self.verify_page = bool(re.search(r"验证|确认|核对|检查|\b(?:verify|check|confirm)\b", text, re.I))
                if match := re.search(r'(?:验证|确认|检查|核对).{0,15}(?:出现|显示|包含|看到)\s*[“「"]([^”」"\n]{1,120})[”」"]', text):
                    self.expected_text = match[1]
                self.pending["browser"] = "确认页面操作命中目标元素" + ("，操作后用 snapshot 检查页面结果" if self.verify_page else "")
            self.commands = requested_checks(text)
            self.test_requested = not self.commands and bool(re.search(
                r"(?:运行|执行|跑一下|跑一遍|跑)(?:全部|所有|单元|回归)?测试(?:$|[，。！,；\s]|并|后)|"
                r"\brun (?:the )?(?:unit )?tests?\b", text, re.I))
            self.check_commands()
        if self.read_only:
            self.carry.intersection_update(_READ_TOOLS)
            self.pending = {k: v for k, v in self.pending.items() if k in _READ_TOOLS}
        self.targets = {k: v for k, v in named.items() if k in self.pending and v}
        if "todo" in self.pending and "write" not in self.targets:
            self.pending.pop("write", None)
        self.carry.update(self.pending)
        if "write" in self.pending:
            self.carry.update(("read", "edit"))

    def check_commands(self):
        missing = self.commands - self.passed
        if self.failed_commands:
            self.pending["exec"] = "命令未成功执行"
        elif missing:
            self.pending["exec"] = "核对以下命令的成功退出记录：" + "、".join(sorted(missing))
        elif self.test_requested and not any(_TEST.fullmatch(cmd) for cmd in self.passed):
            self.pending["exec"] = "缺少测试命令成功退出的记录"
        else:
            self.pending.pop("exec", None)

    def remaining_checks(self, tool):
        """Once work has started, a repair may only run an unattempted, requested check."""
        missing = self.commands - self.passed
        if (not tool or not missing or self.failed_commands or self.rejected
                or set(self.pending) != {"exec"} or self.attempted_commands & missing):
            return None

        async def run_once(command, **kwargs):
            if command not in missing:
                raise ValueError("仅可补做尚未执行的指定检查")
            missing.remove(command)
            return await tool.coroutine(command=command, **kwargs)

        return tool.model_copy(update={"coroutine": run_once})

    def record_files(self, operation, paths):
        self.receipts[operation].update(paths)
        if operation == "write":
            self.receipts["present_files"].difference_update(paths)
            if self.commands or self.test_requested:
                self.passed.clear()
                self.check_commands()
        for key, expected in self.targets.items():
            missing = expected - self.receipts[key]
            if missing:
                label = "写入" if key == "write" else "用 present_files 交付"
                self.pending[key] = label + "、".join(sorted(missing))
            else:
                self.pending.pop(key, None)
        if not self.targets.get(operation):
            self.pending.pop(operation, None)

    def missing_cards(self):
        if self.rejected or self.delivery_failed or set(self.pending) != {"present_files"}:
            return []
        missing = self.targets.get("present_files", set()) - self.receipts["present_files"]
        if len(missing) <= 12 and all(self.versions.get(path) for path in missing):
            return sorted(missing)
        return []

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
        if name in {"write", "edit", "exec", "subtasks", "save_skill", "askUserQuestion", "present_files"} or (
                name in {"todo", "userMemory"} and data.get("action") != "list"):
            self.attempted = True
        if name == "subtasks":
            issue = "子任务调用失败" if error else review_batch(data)
            if issue:
                previous = self.pending.get("subtasks")
                self.reviewer_notes = reviewer_notes(data) if self.read_only and not error else ""
                if previous and self.reviewer_notes:
                    self.reviewer_notes = f"此前的委派未通过核验（{previous}）。\n\n" + self.reviewer_notes
                self.pending["subtasks"] = f"{previous}；{issue}" if previous else issue
                return
            # A verified calculation can share a batch with a writer. Only count
            # paths backed by both a successful mutation and an exact file check.
            if "read" not in self.pending:
                versions = {}
                for row in data["results"]:
                    checked = {item.get("path") for item in row["checks"] if item.get("verified")}
                    for event in row["evidence"]:
                        path = event.get("path")
                        if (path and path in checked and path in row.get("changed_files", [])
                                and event.get("tool") in {"write", "edit"}):
                            versions[path] = event.get("artifactId")
                if versions:
                    self.versions.update(versions)
                    self.verified_paths.extend(versions)
                    self.record_files("write", versions)
        if name == "planTask" and (error or data.get("status") in {"failed", "blocked", "partial"}):
            self.pending[name] = "委派任务受阻或失败"
            self.attempted = True
        if name == "browser":
            action = data.get("action")
            if action in {"click", "type", "select", "eval"} or error or data.get("error"):
                self.attempted = True
            if self.browser_action and not self.rejected and not (error or data.get("error") or data.get("rejected")):
                result = data.get("result")
                found = isinstance(result, dict) and result.get("found") is True
                if action == self.browser_action:
                    self.interacted = found
                    if not found:
                        self.pending["browser"] = "未命中目标元素"
                    elif self.verify_page:
                        self.pending["browser"] = "操作后用 snapshot 检查页面结果"
                    else:
                        self.pending.pop("browser", None)
                elif (self.interacted and action in {"snapshot", "wait"} and found and result.get("text")
                      and self.expected_text in result["text"]):
                    self.pending.pop("browser", None)
        if name == "exec":
            command = data.get("command")
            self.attempted_commands.add(command)
            if (error or data.get("error") or data.get("ok") is False or data.get("rejected")
                    or data.get("timedOut") or not command or type(data.get("exitCode")) is not int
                    or data.get("exitCode") != 0):
                self.failed_commands.add(command)
                self.passed.discard(command)
            else:
                self.failed_commands.discard(command)
                self.passed.add(command)
            self.check_commands()
        if name == "present_files" and (error or not data.get("items") or any(
                item.get("archiveError") for item in data["items"])):
            self.delivery_failed = True
            self.attempted = True
            self.pending["present_files"] = "未能验证文件或归档失败，请检查交付物"
        if data.get("rejected"):
            self.rejected = True
        if error or data.get("error") or data.get("ok") is False or self.rejected:
            return
        if name and name != "load_tools":
            self.used.add(name)
        if name == "userMemory":
            if data.get("ok") and data.get("action") == self.memory_action:
                self.pending.pop(name, None)
        elif name == "todo":
            if data.get("ok") and data.get("action") in {"create", "add", "update", "remove", "delete"}:
                self.pending.pop(name, None)
        elif name in {"write", "edit"} and data.get("path") and "read" not in self.pending:
            self.versions[data["path"]] = data.get("artifactId")
            self.record_files("write", [data["path"]])
        elif name == "present_files" and data.get("items") and not any(
                item.get("archiveError") for item in data["items"]):
            delivered = []
            for item in data["items"]:
                path, version = item.get("target"), item.get("artifactId")
                if item.get("kind") != "file" or not path:
                    continue
                if not version or self.versions.get(path, version) != version:
                    self.delivery_failed = True
                    continue
                delivered.append(path)
            self.record_files(name, delivered)
        elif name == "read" and "content" in data and data.get("path"):
            self.read_paths.add(data["path"])
            if len(self.read_paths) >= self.min_reads:
                self.pending.pop(name, None)
        elif name == "conversation_search" and "hits" in data:
            self.pending.pop(name, None)

    def unsupported(self, text):
        if not self.pending or not text.strip():
            return False
        if text.lstrip().startswith("{"):
            try:
                payload = json.loads(text)
            except (ValueError, RecursionError):
                payload = {}
            if isinstance(payload, dict) and (
                    any(payload.get(key) is True for key in ("success", "ok", "completed", "verified", "passed"))
                    or payload.get("status") in ("success", "completed", "done", "passed", "ok")):
                return True
        if self.pending.keys() & (self.targets.keys() | {"exec", "browser"}) and re.fullmatch(
                r"\s*(?:OK|成功|搞定|完成|通过|PASS|SUCCESS)[.。!！\s]*", text, re.I):
            return True
        if "browser" in self.pending and re.search(r"已(?:提交|点击|验证|输入|填写)|\b(?:clicked|submitted)\b", text, re.I):
            return True
        if "fileVersion" in self.pending or "文件并发冲突" in self.pending.get("subtasks", ""):
            return True
        if "userMemory" in self.pending and re.search(r"已(?:删除|移除|清除|更正|改好|改为|保存|记住)|记住了", text):
            return True
        if self.pending.keys() & {"subtasks", "exec", "browser", "planTask", "conflict"} and re.search(
                r"全部完成|均已|(?<!未)(?<!没有)成功|(?<!未)(?<!未能)(?<!无法)完成(?!不了)|(?<!未)(?<!没有)通过|搞定|完毕|\b(?:success(?:ful(?:ly)?)?|passed|finished|verified)\b", text, re.I):
            return True
        if self.pending.keys() & (self.targets.keys() | {"present_files"}) and re.search(
                r"全部完成|已交付|已生成|已保存|已修改|已创建|已更新|已写入|已导出|已完成|\b(?:done|created|saved|delivered|completed)\b", text, re.I):
            return True
        if _CLAIM.search(text):
            return True
        if re.search(r"[?？]|无法|失败|缺少|不能|未能|未找到|未通过|未完成|未运行|没有通过|尚未|未执行|"
                     r"请提供|需要确认|拒绝|超时|cannot|failed|unable|not (?:run|executed|completed)", text, re.I):
            return False
        if "analyze_table" in self.pending or "exec" in self.pending and (self.commands or self.test_requested):
            return True
        return bool(self.pending.keys() & {"conversation_search", "todo", "read"})
