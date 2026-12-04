"""Inbound-history compaction + conversation recording (mirrors context-compression.ts)."""
from __future__ import annotations

import asyncio

from langchain_core.messages import (AIMessage, BaseMessage, HumanMessage, SystemMessage,
                                     ToolMessage)
from langgraph.prebuilt import create_react_agent

from .. import config, stores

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
    if config.COMPACT_AT > 0:
        return config.COMPACT_AT
    return int(await _detect_context_window() * 0.8)


_summary_cache: dict[str, dict] = {}


async def run_summarizer(messages: list[dict]) -> str:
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


async def compact_messages(messages: list, thread_id: str | None = None) -> list:
    keep = config.KEEP_MESSAGES
    if not isinstance(messages, list) or len(messages) <= keep + 2:
        return messages
    threshold = await compaction_threshold()
    if estimate_messages(messages) <= threshold:
        return messages
    old_count = len(messages) - keep
    while old_count > 0 and message_text(messages[old_count])[0] == "tool":
        old_count -= 1
    if old_count < 2:
        return messages
    old_part, recent = messages[:old_count], messages[old_count:]
    plain = []
    for m in old_part:
        role, text = message_text(m)
        if text.strip():
            plain.append({"role": "assistant" if role in ("assistant", "tool") else "user",
                          "content": text})
    if not plain:
        return messages
    cache_key = thread_id or "__no_thread__"
    cached = _summary_cache.get(cache_key)
    try:
        if cached and cached["count"] >= old_count:
            summary = cached["summary"]
        elif cached:
            summary = await run_summarizer(
                [{"role": "user", "content":
                  f"Merge this existing summary with the new dialogue, output the updated full summary:\n\n{cached['summary']}"}]
                + plain[cached["count"]:])
        else:
            summary = await run_summarizer(plain)
        _summary_cache[cache_key] = {"summary": summary, "count": old_count}
    except Exception as e:
        print(f"[context-compression] summarization failed, passing full history through: {e}")
        return messages
    if not summary.strip():
        return messages
    print(f"[context-compression] compacted {old_count} messages -> summary + {len(recent)} recent")
    return [SystemMessage(content=f"[Earlier conversation summary]\n\n{summary}"), *recent]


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
                      reasoning_segments: list[dict] | None = None) -> None:
    if not user_id:
        return
    try:
        await asyncio.to_thread(stores.record_conversation, user_id,
                                thread_id, user_text, assistant_text,
                                reasoning, reasoning_started_at, reasoning_ended_at,
                                reasoning_segments=reasoning_segments)
    except Exception as e:
        print(f"[conversation-store] record failed: {e}")
