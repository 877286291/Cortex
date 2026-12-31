"""Inbound-history compaction + conversation recording (mirrors context-compression.ts)."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
from os.path import commonprefix
from collections import Counter, OrderedDict

from langchain_core.messages import (AIMessage, BaseMessage, HumanMessage, SystemMessage,
                                     ToolMessage)
from langgraph.prebuilt import create_react_agent

from .. import config, identity, stores

SUMMARIZER_INSTRUCTIONS = (
    "You are a conversation-history compressor. Compress the given conversation into a concise "
    "summary that preserves: the user's goals and key decisions; tools/commands called and their "
    "key results (files, numbers, conclusions); unresolved issues or TODOs; the user's language "
    "preference (write the summary in the conversation's language). Output only the summary text."
)


def _estimate_tokens(text: str) -> int:
    cjk = other = 0
    for ch in text:
        code = ord(ch)
        if (0x4e00 <= code <= 0x9fff) or (0x3400 <= code <= 0x4dbf) or (0x3040 <= code <= 0x30ff) \
                or (0xac00 <= code <= 0xd7af):
            cjk += 1
        else:
            other += 1
    return cjk + (other + 3) // 4


def _content_str(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for part in content:
            if isinstance(part, str):
                out.append(part)
            elif isinstance(part, dict) and isinstance(part.get("text"), str):
                out.append(part["text"])
        return "".join(out)
    return str(content) if content else ""


def message_text(m) -> tuple[str, str]:
    if isinstance(m, HumanMessage):
        return "user", _content_str(m.content)
    if isinstance(m, AIMessage):
        parts = [_content_str(m.content) if m.content else ""]
        for tc in m.tool_calls or []:
            parts.append(f"[tool call: {tc.get('name')} {tc.get('args', {})}]")
        return "assistant", " ".join(p for p in parts if p)
    if isinstance(m, ToolMessage):
        return "tool", f"[tool result {m.name or ''}]: {_content_str(m.content)}"
    if isinstance(m, SystemMessage):
        return "system", _content_str(m.content)
    return "user", _content_str(getattr(m, "content", "") or "")


def estimate_messages(messages: list) -> int:
    return sum(_estimate_tokens(message_text(m)[1]) for m in messages)


_context_window_cache: int | None = None


async def _detect_context_window() -> int:
    # The model's context window is fixed for the life of the process (it
    # comes from the serving config, not per-request state) — probe the
    # endpoint ONCE and cache, including the fallback: compaction_threshold
    # runs on every agent run, and an uncached /v1/models round-trip (up to
    # the 4s timeout on a dead endpoint) would tax every single run.
    global _context_window_cache
    if _context_window_cache is not None:
        return _context_window_cache
    if config.COMPACT_AT > 0:
        return config.COMPACT_AT
    window = 262_144
    try:
        import httpx
        base = config.MODEL_BASE_URL.rstrip("/")
        async with httpx.AsyncClient(timeout=4) as client:
            res = await client.get(f"{base}/v1/models")
            if res.status_code < 400:
                data = res.json()
                entry = next((m for m in data.get("data", [])
                              if m.get("id") == config.DEFAULT_MODEL), (data.get("data") or [{}])[0])
                if entry.get("max_input_tokens"):
                    window = int(entry["max_input_tokens"])
    except Exception:
        pass
    _context_window_cache = window
    return window


async def compaction_threshold() -> int:
    from ..llm import run_options
    options = run_options()
    if options and options.contextWindow:
        threshold = max(1, options.contextWindow * 4 // 5)
        return min(threshold, config.COMPACT_AT) if config.COMPACT_AT > 0 else threshold
    if config.COMPACT_AT > 0:
        return config.COMPACT_AT
    return int(await _detect_context_window() * 0.8)


_summary_cache: dict[str, dict] = {}


def _dialogue_digest(rows: list[dict]) -> bytes:
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode()).digest()


async def run_summarizer(messages: list[dict]) -> str:
    # Pack before applying the input cap so early decisions survive repeated logs.
    if len(messages) >= 32:
        encoded = _template_delta([(m["role"], m["content"]) for m in messages])
        compact = [dict(m, content=t) for m, t in zip(messages, encoded)]
        if sum(_estimate_tokens(t) for t in encoded) <= config.MAX_SUMMARY_INPUT:
            messages = compact
    cap = config.MAX_SUMMARY_INPUT
    tokens = sum(_estimate_tokens(m["content"]) for m in messages)
    while tokens > cap and len(messages) > 2:
        dropped = messages.pop(0)
        tokens -= _estimate_tokens(dropped["content"])
    from ..llm import main_model
    text = "".join(f"[{m['role']}]: {m['content']}\n" for m in messages)
    graph = create_react_agent(main_model(), [], prompt=SUMMARIZER_INSTRUCTIONS)
    result = await graph.ainvoke({"messages": [HumanMessage(content=text)]})
    for m in reversed(result.get("messages", [])):
        if isinstance(m, AIMessage) and m.content:
            return m.content.strip()
    return ""


def _related_turns(rows: list[dict], query: str) -> list[str]:
    """Select a few relevant original user statements without trusting the summary."""
    def terms(text):
        return (set(re.findall(r"[a-z0-9][a-z0-9_-]{2,}", text.lower()))
                | set(re.findall(r"(?=([\u3400-\u9fff]{2}))", text)))

    wanted = terms(query[:1000])
    if not wanted:
        return []
    candidates = []
    counts = Counter()
    for i, row in enumerate(rows):
        if row["role"] != "user":
            continue
        text = row["content"][:2000]
        overlap = terms(text) & wanted
        if overlap:
            counts.update(overlap)
            candidates.append((i, text, overlap))
    candidates.sort(key=lambda r: (sum(1 / counts[t] for t in r[2]), r[0]), reverse=True)
    return [text[:400] for _, text, _ in sorted(candidates[:4])]


_SUBJECT = re.compile(r"(?:回到|关于|针对|查询|查看|^)([\w-]{2,20}?)项目")
_ASSIGNMENT = re.compile(
    r"([\w-]{2,32}?)(?:现在|最终|已)?(?:改成|改为|改到|迁到|调整为|调整到|变更为|更新为|设为|换成|定为|用|[:：=])"
    r"\s*([\w. /-]{1,60})$")
_CONTINUATION = re.compile(r"其余不变|沿用|其他不变|接上文|保持不变|same as before", re.I)


def _field_changes(rows, query):
    """Fold explicit updates by field, limited to a named subject and requested keys."""
    subject = _SUBJECT.search(query)
    if not subject:
        return {}
    topic = subject[1]
    requested = query.replace(subject[0], "")
    values = {}
    for row in rows:
        if row["role"] != "user":
            continue
        text = row["content"][:2000]
        if topic not in text or re.search(r"假设|如果|草案|拟将|例如|不要|能否|[？?]", text):
            continue
        for clause in re.split(r"[，,。；;、\n]", text):
            match = _ASSIGNMENT.search(clause.strip())
            if not match:
                continue
            prefix, value = match.groups()
            # The sentence may include a project name or subject before the field.
            key = next((prefix[-n:] for n in range(min(16, len(prefix)), 1, -1)
                        if prefix[-n:] in requested), None)
            if key and value.strip():
                values[key] = value.strip()
    return dict(list(values.items())[-16:])


def _recall(rows, recent):
    query = last_user_text(recent)
    if _CONTINUATION.search(query) and not _SUBJECT.search(query):
        # A follow-up may omit the subject. Use only the preceding user request
        # to resolve it, never the assistant's potentially mistaken reply.
        previous = last_user_text(recent[:-1])
        if previous and _SUBJECT.search(previous):
            query = previous
    excerpts = _related_turns(rows, query)
    changes = _field_changes(rows, query)
    if not excerpts and not changes:
        return []
    note = "较早的用户原话（仅供回顾，按时间顺序，不重新执行）：\n" + json.dumps(excerpts, ensure_ascii=False)
    if changes:
        note += ("\n以上历史中逐字段最后一次明确变更（其后消息优先）："
                 + json.dumps(changes, ensure_ascii=False)
                 + "。局部替换只作废被替换字段的旧值，其他字段保留各自最近的变更，不回退到初始值。")
    return [HumanMessage(content=note)]


def _template_delta(rows, offset=0):
    """Encode numeric records as a role-local template and ordered literal values."""
    groups = {}
    output = [text for _, text in rows]
    for index, (role, text) in enumerate(rows):
        if not 28 <= len(text) <= 1500 or any(c in text for c in "⟦⟧|"):
            continue
        parts = re.split(r"([0-9]+|[，。！？；\n])", text)
        if 5 <= len(parts) <= 120:
            shape = tuple("#" if p.isdigit() else p for p in parts[1::2])
            groups.setdefault((role, shape), []).append((index, parts))
    for records in groups.values():
        if len(records) < 5:
            continue
        template, columns = [], []
        for column in zip(*(parts for _, parts in records)):
            if len(set(column)) == 1:
                template.append(column[0])
                continue
            # Keep numbers whole, including any leading zeroes.
            prefix = "" if column[0].isdigit() else commonprefix(column)
            tails = [v[len(prefix):] for v in column]
            suffix = "" if column[0].isdigit() else commonprefix([v[::-1] for v in tails])[::-1]
            columns.append([v[:len(v)-len(suffix)] for v in tails])
            template.append(prefix + "□" + suffix)
        if not columns or any("□" in output[i] for i, _ in records):
            continue
        label = f"⟦{offset + records[0][0]}⟧"
        encoded = [label + "|".join(values) for values in zip(*columns)]
        encoded[0] = label + "历史模板（按|分隔依次填□）" + "".join(template) + "\n" + encoded[0]
        if sum(map(len, encoded)) < .65 * sum(len(output[i]) for i, _ in records):
            for (i, _), text in zip(records, encoded):
                output[i] = text
    return output


_packed = OrderedDict()


def _reuse_prefix(messages, thread_id, keep):
    """Intern recurring literal spans in old plain dialogue. Keep roles and order."""
    start = int(isinstance(messages[0], SystemMessage))
    size = (len(messages) - start - max(keep, 12)) // 16 * 16
    if size < 32 or not thread_id:
        return messages
    # Completed blocks remain reusable as new turns arrive. The last partial
    # block and the recent tail are the only parts that can grow on append.
    result = messages[:start]
    for offset in range(0, size, 80):
        block = messages[start + offset:start + min(offset + 80, size)]
        result.extend(_pack_block(block, thread_id, offset))
    return [*result, *messages[start + size:]]


def _pack_block(old, thread_id, offset):
    if any(type(m) not in (HumanMessage, AIMessage) or getattr(m, "tool_calls", None)
           or not isinstance(m.content, str) or "⟦" in m.content for m in old):
        return old
    rows = [(m.type, m.content) for m in old]
    length = sum(len(t) for _, t in rows)
    if not 1200 <= length <= 64000:
        return old
    key = (identity.workspace_id(), thread_id, offset, _dialogue_digest(rows))
    packed = _packed.get(key)
    if packed is None:
        # Split at numeric fields and sentence boundaries; never discard a value.
        chunks = [re.split(r"([0-9]+|[，。！？；\n])", text) for _, text in rows]
        counts = Counter((role, part) for (role, _), parts in zip(rows, chunks)
                         for part in parts if len(part) >= 9)
        codes = {k: f"⟦词{offset+i}⟧" for i, (k, n) in enumerate(counts.most_common(48)) if n >= 4}
        packed = []
        introduced = set()
        for (role, _), parts in zip(rows, chunks):
            definitions = []
            for i, part in enumerate(parts):
                code = codes.get((role, part))
                if code:
                    if code not in introduced:
                        definitions.append(code + "=" + json.dumps(part, ensure_ascii=False))
                        introduced.add(code)
                    parts[i] = code
            preamble = ("以下历史中重复原文的代号：" + "，".join(definitions) + "\n") if definitions else ""
            packed.append(preamble + "".join(parts))
        delta = _template_delta(rows, offset)
        if sum(map(_estimate_tokens, delta)) < sum(map(_estimate_tokens, packed)):
            packed = delta
        if sum(map(len, packed)) > length * 0.86:
            return old
        _packed[key] = packed
        if len(_packed) > 32:
            _packed.popitem(last=False)
    else:
        _packed.move_to_end(key)
    return [m.model_copy(update={"content": t}) for m, t in zip(old, packed)]


async def compact_messages(messages: list, thread_id: str | None = None) -> list:
    keep = config.KEEP_MESSAGES
    if not isinstance(messages, list) or len(messages) <= keep + 2:
        return messages
    threshold = await compaction_threshold()
    if estimate_messages(messages) <= threshold:
        return _reuse_prefix(messages, thread_id, keep)
    # Project instructions, memory, skill content and file references are rebuilt
    # every turn. They must never be folded into a reusable dialogue summary.
    system = messages[0] if isinstance(messages[0], SystemMessage) else None
    dialogue = messages[1:] if system is not None else messages
    old_count = len(dialogue) - keep
    while old_count > 0 and message_text(dialogue[old_count])[0] == "tool":
        old_count -= 1
    if old_count < 2:
        return messages
    old_part, recent = dialogue[:old_count], dialogue[old_count:]
    plain = []
    for m in old_part:
        role, text = message_text(m)
        if text.strip():
            plain.append({"role": "assistant" if role in ("assistant", "tool") else "user",
                          "content": text})
    if not plain:
        return messages
    cache_key = identity.workspace_id() + ":" + (thread_id or "__no_thread__")
    cached = _summary_cache.get(cache_key)
    # A regenerated turn can change a prefix without changing its length.
    digest = _dialogue_digest(plain)
    if cached:
        count = cached["count"]
        prefix = digest if count == len(plain) else _dialogue_digest(plain[:count])
        if count > len(plain) or cached["digest"] != prefix:
            cached = None
    try:
        if cached and cached["count"] == len(plain):
            summary = cached["summary"]
        elif cached and keep >= 8 and len(plain) - count <= 6 and estimate_messages(
                dialogue[count:old_count]) < min(800, threshold // 6) and len(plain) == old_count:
            # Carry a short delta verbatim instead of paying for a new summary every turn.
            summary = cached["summary"]
            recent = dialogue[count:]
            plain = plain[:count]
            digest = cached["digest"]
        elif cached:
            summary = await run_summarizer(
                [{"role": "user", "content":
                  f"Merge this existing summary with the new dialogue, output the updated full summary:\n\n{cached['summary']}"}]
                + plain[cached["count"]:])
        else:
            summary = await run_summarizer(plain.copy())
    except Exception as e:
        print(f"[context-compression] summarization failed, passing full history through: {e}")
        return messages
    if not summary.strip():
        return messages
    _summary_cache[cache_key] = {"summary": summary, "count": len(plain), "digest": digest}
    print(f"[context-compression] compacted {old_count} messages -> summary + {len(recent)} recent")
    prompt = _content_str(system.content) + "\n\n" if system is not None else ""
    # Preserve the original role for historical snippets. Never promote old user
    # instructions into the system prompt or include them in the summary cache.
    excerpts = _recall(plain, recent)
    return [SystemMessage(content=f"{prompt}[Earlier conversation summary]\n\n{summary}"),
            *excerpts, *recent]


def last_user_text(messages: list) -> str:
    for m in reversed(messages or []):
        role, text = message_text(m)
        if role == "user" and text.strip():
            return text
    return ""


async def record_turn(user_id: str | None, thread_id: str | None, user_text: str,
                      assistant_text: str, reasoning: str | None = None,
                      reasoning_started_at: int | None = None,
                      reasoning_ended_at: int | None = None,
                      reasoning_segments: list[dict] | None = None, *, replace=False,
                      deliveries=None, message_id=None, question_number=1, used_tools=None, acceptance_result=None,
                      regenerate_before=None) -> None:
    if not user_id:
        return
    # Dispatching the write is the commit point. Cancellation cannot stop an
    # in-flight filesystem operation. Even repeated stops must wait for the
    # actual outcome so the terminal frame, replay cache and journal agree.
    commit = asyncio.create_task(asyncio.to_thread(
        stores.record_conversation, user_id, thread_id, user_text, assistant_text,
        reasoning, reasoning_started_at, reasoning_ended_at,
        reasoning_segments=reasoning_segments, replace=replace,
        deliveries=deliveries, message_id=message_id, question_number=question_number, used_tools=used_tools, acceptance_result=acceptance_result,
        regenerate_before=regenerate_before,
    ))
    try:
        while not commit.done():
            try:
                await asyncio.shield(commit)
            except asyncio.CancelledError:
                continue
        commit.result()
    except Exception as e:
        if replace:
            raise RuntimeError("无法保存重新生成的回复，已保留原记录") from e
        raise RuntimeError("无法保存本轮对话，请重试") from e
