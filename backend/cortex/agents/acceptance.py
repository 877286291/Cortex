"""Build delegation receipts from graph messages, never from model-supplied evidence."""
from __future__ import annotations

import json
import re
from pathlib import Path

from langchain_core.messages import AIMessage, ToolMessage

from .. import files, identity
from .parallel_files import relative_target

_BLOCKED = re.compile(r"无法|未能|不能完成|缺少文件|受阻|需要授权|\b(?:unable|cannot|can't|blocked|could not)\b", re.I)
_FAILED = re.compile(r"失败|未完成|未通过|未执行|未验证|部分完成|\b(?:failed|incomplete|not (?:done|completed|verified))\b", re.I)


def collect(messages):
    calls = {}
    evidence = []
    for message in messages:
        if isinstance(message, AIMessage):
            calls.update({call["id"]: call for call in message.tool_calls})
        if not isinstance(message, ToolMessage) or message.name == "load_tools":
            continue
        name = message.name
        call = calls.pop(message.tool_call_id, None)
        try:
            data = json.loads(message.content)
        except (TypeError, ValueError, RecursionError):
            data = None
        if name == "webSearch" and isinstance(data, list):
            sources = [{"url": r["url"], "source": r.get("source")} for r in data
                       if isinstance(r, dict) and r.get("url")]
            data = {"sources": sources[:10], "ok": bool(sources)}
        matched = call and call["name"] == name
        ok = bool(matched and message.status == "success" and isinstance(data, dict) and data
                  and not data.get("error") and data.get("ok") is not False
                  and not data.get("rejected") and not data.get("timedOut"))
        data = data if isinstance(data, dict) else {}
        if name == "exec":
            ok = ok and data.get("exitCode") == 0
        if name in ("write", "edit", "read") and ok:
            path = data.get("path")
            ok = isinstance(path, str) and bool(path) and Path(path) == Path(relative_target(call["args"].get("path", "")))
        if name == "date" and data.get("note"):
            ok = False
        if name == "calculator":
            ok = ok and data.get("expression") == call["args"].get("expression")
        if name == "analyze_table":
            ok = ok and data.get("source") == call["args"].get("source") and "matchedRows" in data
        fields = ("source", "rowCount", "matchedRows", "groupBy", "metrics", "digest", "path", "artifactId", "version", "bytes", "replacements", "exitCode", "timedOut",
                  "rejected", "url", "finalUrl", "sources", "expression", "result", "results")
        evidence.append({"tool": name, "callId": message.tool_call_id, "ok": ok,
                         **{k: data[k] for k in fields if k in data}})
    for call in calls.values():
        if call["name"] != "load_tools":
            evidence.append({"tool": call["name"], "callId": call["id"], "ok": False})
    return evidence


def matches_file(raw, content):
    try:
        path = files.resolve_in_workspace(identity.workspace_id(), raw)
        expected = content.encode("utf8")
        if path.is_file() and path.stat().st_size == len(expected):
            with path.open("rb") as source:
                return source.read(len(expected) + 1) == expected
    except (OSError, ValueError):
        pass
    return False


def _numeric_answer(answer, expression):
    """Normalize only an exact numeric reply or the identical equation with presentation markup."""
    text = answer.strip().rstrip("。").strip()
    def unwrap(value):
        for marker in ("**", "__", "\x60"):
            if value.startswith(marker) and value.endswith(marker):
                return value[len(marker):-len(marker)].strip()
        return value

    text = unwrap(text)
    if text.count("=") == 1:
        lhs, rhs = text.split("=")
        lhs = unwrap(lhs.strip()).replace("×", "*").replace("÷", "/")
        if re.sub(r"\s+", "", lhs) != re.sub(r"\s+", "", expression):
            return None
        text = unwrap(rhs.strip())
    return text if re.fullmatch(r"-?\d+(?:\.\d+)?", text) else None


def receipt(answer, evidence, *, expected_files=None, expression=None, conflicts=(), error=False):
    writes = {e["path"] for e in evidence if e["ok"] and e["tool"] in ("write", "edit")}
    issues = []
    checks = []
    for raw, content in (expected_files or {}).items():
        verified = raw in writes and matches_file(raw, content)
        checks.append({"path": raw, "verified": verified})
    if expression:
        number = _numeric_answer(answer, expression)
        verified = number is not None and any(
            e["ok"] and e["tool"] == "calculator" and e.get("expression") == expression
            and e.get("result") == number for e in evidence)
        if verified:
            answer = number
        checks.append({"expression": expression, "verified": verified})
    if conflicts:
        issues.append("文件并发冲突，需重新读取后串行处理")
    if error:
        issues.append("未取得完整答复")
    if any(not e["ok"] for e in evidence):
        issues.append("存在失败、超时或被拒绝的工具调用")
    if any(not c["verified"] for c in checks):
        issues.append("验收条件未通过")
    if _BLOCKED.search(answer) or any(e.get("rejected") for e in evidence):
        status = "blocked"
        issues.append("任务受阻")
    elif issues or _FAILED.search(re.sub(r"未执行(?:任何)?(?:命令|脚本)", "", answer) if writes else answer):
        status = "partial" if writes or any(c["verified"] for c in checks) else "failed"
        if not issues:
            issues.append("子任务报告未完成")
    elif not checks or writes - set(expected_files or {}):
        status = "unverified"
        issues.append("缺少可独立核验的验收条件")
    else:
        status = "verified"
    return {"ok": status == "verified", "status": status, "answer": answer,
            "evidence": evidence, "checks": checks, "changed_files": sorted(writes),
            "remaining_issues": issues, "needs_review": status != "verified"}


def review_batch(data):
    """Recheck every branch before accepting a batch-wide success flag."""
    rows = data.get("results")
    if not isinstance(rows, list) or not 2 <= len(rows) <= 5:
        return "未收到完整子任务结果"
    labels = {"verified": "已核验", "unverified": "待核验", "partial": "部分完成",
              "blocked": "受阻", "failed": "失败"}
    summaries = []
    valid = data.get("ok") is True
    for index, row in enumerate(rows, 1):
        if not isinstance(row, dict):
            return "子任务结果格式异常"
        checks = row.get("checks")
        evidence = row.get("evidence")
        verified = (row.get("index") == index and row.get("status") == "verified" and row.get("ok") is True
                    and not row.get("remaining_issues") and not row.get("needs_review")
                    and isinstance(checks, list) and checks and isinstance(evidence, list) and evidence
                    and all(isinstance(c, dict) and c.get("verified") is True for c in checks)
                    and all(isinstance(e, dict) and e.get("ok") is True for e in evidence))
        valid = valid and verified
        label = labels.get(row.get("status"), "待核验")
        if not verified and label == "已核验":
            label = "待核验"
        if any("并发冲突" in str(x) for x in row.get("remaining_issues", [])):
            label += "（文件并发冲突）"
        paths = row.get("changed_files")
        if isinstance(paths, list) and paths:
            label += "（已写入 " + "、".join(str(p) for p in paths) + "）"
        summaries.append(f"第{index}项{label}")
    return "" if valid else "子任务尚未核验完毕，" + "，".join(summaries)


def reviewer_notes(data):
    """Expose read-only observations as quoted notes, never as verified results."""
    rows = data.get("results")
    if not isinstance(rows, list) or not 2 <= len(rows) <= 5:
        return ""
    parts = ["以下是只读审阅意见，尚未独立核验。"]
    for index, row in enumerate(rows, 1):
        if (not isinstance(row, dict) or row.get("index") != index or row.get("role") != "reviewer"
                or row.get("status") not in {"unverified", "blocked"} or row.get("checks") != []
                or row.get("changed_files") != [] or not isinstance(row.get("answer"), str)
                or not row["answer"].strip()):
            return ""
        evidence = row.get("evidence")
        # Discovery and cross-checks can accompany the actual source read.
        if (not isinstance(evidence, list)
                or not all(isinstance(e, dict) and e.get("ok") is True
                           and e.get("tool") in {"read", "glob", "grep", "project_search",
                                                 "analyze_table", "calculator", "unit", "date"}
                           for e in evidence)
                or not any(e["tool"] == "read" and e.get("path") for e in evidence)):
            return ""
        parts.append(f"第 {index} 项\n\n" + "\n".join("    " + line for line in row["answer"].splitlines()))
    return "\n\n".join(parts)


def recovered_files(messages):
    """Recheck only an unambiguous file batch after a subsequent coordinator repair."""
    batches = [call for m in messages if isinstance(m, AIMessage)
               for call in m.tool_calls if call["name"] == "subtasks"]
    if len(batches) != 1:
        return []
    batch = batches[0]
    result = next((m for m in messages if isinstance(m, ToolMessage)
                   and m.name == "subtasks" and m.tool_call_id == batch["id"]), None)
    if result is None or result.status != "success":
        return []
    try:
        rows = json.loads(result.content)["results"]
        tasks = batch["args"]["tasks"]
        if len(tasks) != len(rows) or not 2 <= len(rows) <= 5:
            return []
        expected = {}
        required = set()
        for task, row in zip(tasks, rows):
            targets = task.get("expected_files")
            if not targets or task.get("expression") or expected.keys() & targets.keys():
                return []
            if row["status"] != "verified":
                if row["status"] not in ("failed", "partial") or any(
                        e.get("rejected") or e.get("tool") not in ("write", "read", "edit")
                        for e in row["evidence"]):
                    return []
                required.update(targets)
            expected.update(targets)
        later = collect(messages[messages.index(result) + 1:])
        written = {e["path"] for e in later if e["ok"] and e["tool"] in ("write", "edit")}
        if not required or not required <= written:
            return []
        if all(matches_file(raw, content) for raw, content in expected.items()):
            return sorted(expected)
    except (AttributeError, ValueError, TypeError, KeyError, RecursionError):
        return []
    return []
