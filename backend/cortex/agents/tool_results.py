"""Compact the model's copy only. SSE, delivery cards and graph state retain full results."""
from __future__ import annotations

import json
import re

from langchain_core.messages import ToolMessage


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _render(name, data):
    if isinstance(data, dict) and not data.get("error") and data.get("ok") is not False:
        if name == "read" and isinstance(data.get("content"), str):
            # Keep every numbered line verbatim, including long lines and final pages.
            content = data.pop("content")
            return _json({k: v for k, v in data.items() if v is not None and v is not False}) + "\n" + content
        if name == "calculator" and ("result" in data or "results" in data):
            data.pop("expression", None)
        if name == "show_widget" and data.get("kind") == "widget":
            # HTML was already sent in the tool arguments.
            data.pop("html", None)
        elif name == "todo" and "todos" in data:
            data.pop("message", None)
        elif name == "grep" and isinstance(data.get("matches"), list):
            matches = data["matches"]
            if matches and all(isinstance(m, dict) and set(m) == {"file", "line", "text"} for m in matches):
                data["columns"] = ["file", "line", "text"]
                data["matches"] = [[m["file"], m["line"], m["text"]] for m in matches]
        elif name == "exec" and data.get("exitCode") == 0 and not data.get("rejected"):
            data.pop("command", None)
    return _json(data)


def _deduplicate(name, data, seen):
    # Sources only refer to earlier messages in this exact model request.
    if name == "project_search" and isinstance(data, dict) and not data.get("error"):
        items = data.get("hits")
        fields = ("url", "path", "location", "text")
    elif name == "webSearch" and isinstance(data, list):
        items = data
        fields = ("url", "source", "title", "snippet")
    elif name == "fetchWeb" and isinstance(data, dict) and data.get("ok") and data.get("content"):
        key = (name, data.get("finalUrl") or data.get("url"), data["content"])
        if key in seen:
            data["content"] = "同本轮前文已返回的原文"
        seen.add(key)
        return
    else:
        return
    if not isinstance(items, list):
        return
    keep = []
    for item in items:
        if not isinstance(item, dict) or not all(isinstance(item.get(f), str) for f in fields):
            keep.append(item)
            continue
        key = (name, *(item[f] for f in fields))
        if key not in seen:
            keep.append(item)
            seen.add(key)
    if len(keep) < len(items):
        keep.append({"duplicatesInContext": len(items) - len(keep)})
        items[:] = keep


_RESEARCH_REQUEST = re.compile(r"原文|核实|核查|调研|项目资料|知识库|书签|多源|查证|\bresearch\b", re.I)
_METADATA = re.compile(r"作者|创建日期|状态|标题|\b(?:created|author|status|sponsor)\b", re.I)
_BODY = re.compile(r"规则|算法|正文|全文|逐字|条款|示例|实现|比较|分析|区别|理由|摘录|"
                   r"\b(?:full text|rules?|explain|examples?|compare|quote)\b", re.I)
_FIELD = re.compile(r"^(Author[s]?|Sponsor[s]?|Created|Status|Title|Version|Published|Requires|"
                    r"Replaces|Superseded-By|Updated|Type|Topic|Abstract|Summary)\s*:\s*(.*)$", re.I)


def _metadata_excerpt(text, request):
    """Use labeled front matter only when the requested fields can be located."""
    if len(text) < 800 or not _METADATA.search(request) or _BODY.search(request):
        return text
    header, sep, body = text.partition("\nTable of Contents\n")
    if not sep or len(header) > 3000:
        return text
    lines = header.splitlines()
    fields = {}
    for i, line in enumerate(lines):
        match = _FIELD.fullmatch(line.strip())
        if not match:
            continue
        field = match[1].lower()
        if field in ("authors", "sponsors"):
            field = field[:-1]
        if field in fields:
            return text
        value = [match[2]] if match[2] else []
        for item in lines[i+1:]:
            if re.match(r"^[A-Za-z][\w -]{0,35}\s*:", item):
                break
            value.append(item)
        if value:
            fields[field] = " ".join(value)
    for pattern, key in (("作者|author", "author"), ("创建日期|created", "created"),
                         ("状态|status", "status"), ("sponsor", "sponsor")):
        if re.search(pattern, request, re.I) and key not in fields:
            return text
    if len(fields) < 3:
        return text
    excerpt = [lines[0], *(f"{key}: {value}" for key, value in fields.items())]
    # Include the actual abstract, not an entry in the table of contents.
    abstract = body.rsplit("\nAbstract\n", 1)
    if len(abstract) == 2:
        excerpt.append("Abstract: " + abstract[1][:360])
    result = "\n".join(excerpt)
    return result if len(result) < len(text) * .7 else text


def _research_result(name, data, request, previous):
    if not isinstance(data, dict) or data.get("error") or data.get("ok") is False:
        return
    if name == "project_search" and not re.search(r"分数|得分|相关度|score", request, re.I):
        for hit in data.get("hits") or []:
            if isinstance(hit, dict):
                hit.pop("score", None)
    if name == "read" and not data.get("truncated") and not data.get("notice") and data.get("startLine") == 1:
        if not re.search(r"大小|字节|行数|size|bytes", request, re.I):
            for key in ("size", "totalLines", "startLine"):
                data.pop(key, None)
    if name != "fetchWeb" or not data.get("ok") or not isinstance(data.get("content"), str):
        return
    url = data.get("finalUrl") or data.get("url")
    if not url:
        return
    if data.get("finalUrl") == data.get("url"):
        data.pop("finalUrl")
    text = data["content"]
    prior = previous.get(url)
    if prior is None:
        excerpt = _metadata_excerpt(text, request)
        if excerpt != text:
            data["content"] = excerpt
            data["excerpt"] = "文首字段节选，需正文可再次读取"
        previous[url] = excerpt
    elif len(prior) >= 256 and len(text) > len(prior) and text.startswith(prior):
        # The same prompt still contains the exact prefix. Never reference a
        # different URL or a prefix that was only present in the raw tool log.
        data["content"] = text[len(prior):]
        data["continuedAfterChars"] = len(prior)
        previous[url] = text
    else:
        previous[url] = text


def model_messages(state, pages=None, request=""):
    messages = []
    seen = set()
    previous = {}
    research = _RESEARCH_REQUEST.search(request)
    for msg in state["messages"]:
        if (isinstance(msg, ToolMessage) and msg.status != "error"
                and isinstance(msg.content, str) and msg.content.startswith(("{", "["))):
            try:
                data = json.loads(msg.content)
            except (ValueError, RecursionError):
                pass
            else:
                if (pages and msg.name == "read" and isinstance(data, dict) and data.get("content")
                        and not data.get("error") and pages.get(data.get("path")) == data["content"]):
                    data["content"] = "与本轮开头同路径资料一致"
                if research:
                    _research_result(msg.name, data, request, previous)
                if not (msg.name == "fetchWeb" and isinstance(data, dict) and "continuedAfterChars" in data):
                    _deduplicate(msg.name, data, seen)
                content = _render(msg.name, data)
                if len(content) < len(msg.content):
                    msg = msg.model_copy(update={"content": content})
        messages.append(msg)
    return messages
