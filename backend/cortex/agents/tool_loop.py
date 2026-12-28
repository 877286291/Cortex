"""Detect repeated model/tool cycles without suppressing changed results or new work."""
from __future__ import annotations

import json
import re

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.runnables import RunnableLambda


def _rounds(messages):
    results = {}
    for msg in reversed(messages):
        if isinstance(msg, HumanMessage):
            break
        if isinstance(msg, ToolMessage):
            results[msg.tool_call_id] = msg
        if isinstance(msg, AIMessage):
            if not msg.tool_calls:
                break
            batch = []
            for call in msg.tool_calls:
                result = results.get(call["id"])
                if result is None:
                    return
                content = result.content
                # New artifact IDs and versions do not imply changed file contents.
                if result.status != "error" and call["name"] == "write":
                    content = None
                batch.append((call["name"], call["args"], result.status, content))
            yield batch
            results.clear()


_NUMBERS = dict(zip("一二三四五六七八九十", range(1, 11)))
_NUMBERS.update(zip("one two three four five six seven eight nine ten".split(), range(1, 11)))
_COUNT = re.compile(r"(?<![0-9.])([0-9]{1,2}|[一二三四五六七八九十]|one|two|three|four|five|six|seven|eight|nine|ten)"
                    r"\s*(?:次|遍|times\b)", re.I)


def requested_reads(text, call):
    """Only the user's bounded request for this same successful file read can extend a run."""
    name, args, status, _ = call
    path = args.get("path")
    if name != "read" or status != "success" or not path or path not in text:
        return 0
    for sentence in re.split(r"[。！？!?；;\n]", text):
        if not re.search(r"读取|重读|读文件|\bread\b", sentence, re.I) or not re.search(
                r"(?<![a-zA-Z0-9_./-])" + re.escape(path) + r"(?![a-zA-Z0-9_./-])", sentence):
            continue
        if re.search(r"最多|至多|重试|失败|不要|禁止|若|如果|until|at most|retry|fail|do not", sentence, re.I):
            continue
        match = _COUNT.search(sentence)
        if not match:
            continue
        raw = match[1].lower()
        count = int(raw) if raw.isascii() and raw.isdigit() else _NUMBERS[raw]
        if 4 <= count <= 24:
            return count
    return 0


def repeating(messages, text=""):
    recent = []
    rounds = _rounds(messages)
    for batch in rounds:
        recent.append(batch)
        if len(recent) % 3 == 0:
            n = len(recent) // 3
            if recent[:n] == recent[n:2*n] == recent[2*n:]:
                if n == 1 and len(batch) == 1:
                    limit = requested_reads(text, batch[0])
                    if limit:
                        # Let the model report the count or continue with a different task
                        # after the requested last read. A further repetition trips the guard.
                        count = 3
                        for older in rounds:
                            if older != batch:
                                break
                            count += 1
                        return count > limit
                return True
        if len(recent) == 12:
            break
    return False


def stop_reason(messages, text):
    """Check completed batches. A repeated read requested by the user is useful work."""
    if repeating(messages, text):
        return "cycle"
    rounds = list(_rounds(messages))
    count = sum(map(len, rounds))
    if count < 2:
        return None
    writes = {}
    seen = set()
    stalled = 0
    allowance = 0
    duplicate_write = False
    for batch in reversed(rounds):
        progress = False
        duplicate_write = False
        for call in batch:
            name, args, status, content = call
            path = args.get("path")
            if status == "error":
                continue
            if name == "write" and path and isinstance(args.get("content"), str):
                if writes.get(path) == args["content"]:
                    duplicate_write = True
                else:
                    writes[path] = args["content"]
                    progress = True
            elif name == "edit":
                writes.pop(path, None)
                progress = True
            else:
                if name not in {"read", "glob", "grep", "calculator", "fetchWeb", "project_search",
                                "webSearch", "load_tools", "conversation_search", "date", "unit"}:
                    writes.clear()
                if name == "read" and path in writes and isinstance(content, str):
                    try:
                        page = json.loads(content)
                    except ValueError:
                        page = {}
                    if isinstance(page, dict) and isinstance(page.get("content"), str):
                        raw = "\n".join(line.partition("| ")[2] for line in page["content"].splitlines())
                        if raw.rstrip("\n") != writes[path].rstrip("\n"):
                            writes.pop(path, None)
                limit = requested_reads(text, call) if name == "read" else 0
                allowance = max(allowance, limit)
                signature = (name, json.dumps(args, sort_keys=True), str(content))
                progress |= signature not in seen or bool(limit)
                seen.add(signature)
        stalled = 0 if progress else stalled + 1
        duplicate_write = duplicate_write and not progress
    if duplicate_write and not re.search(r"重复写入|多次写入|写入.{0,8}[次遍]|write.{0,25}times", text, re.I):
        return "duplicate_write"
    if count >= 8 and stalled >= 3:
        return "no_progress"
    # A soft budget at model-step boundaries. Independent work earns extra steps.
    if len(rounds) >= 26 or count >= min(64, 24 + allowance + len(seen)//2):
        return "budget"
    return None


def finish_without_tools(model, reason="cycle"):
    notice = {"cycle": "相同操作和结果已循环出现。", "duplicate_write": "相同文件已重复写入相同内容。",
              "no_progress": "多次调用未获得新结果。", "budget": "本轮工具预算已用完。"}[reason]
    def finish(messages):
        return [*messages, HumanMessage(content=(
            notice + "停止调用工具，仅根据已有的成功结果答复原请求，"
            "如实说明尚未完成或无法核实的部分。"))]
    return RunnableLambda(finish) | model
