"""AG-UI run engine: drives the LangGraph coordinator and yields AG-UI SSE frames.

The event sequence is captured byte-for-byte from the old Mastra backend (see the
ground-truth probe):

    RUN_STARTED
      [per model turn:]
        TEXT_MESSAGE_START / TEXT_MESSAGE_CONTENT... / TEXT_MESSAGE_END   (preamble / answer)
        TOOL_CALL_START / TOOL_CALL_ARGS / TOOL_CALL_END                  (per tool call)
        TOOL_CALL_RESULT                                                 (per tool result)
    RUN_FINISHED

Frames are plain camelCase JSON dicts serialized as ``data: {json}\\n\\n`` — identical to what
CopilotKit v2's ``EventEncoder.encodeSSE`` emits when the client does not negotiate protobuf.
"""
from __future__ import annotations

import asyncio
import json
import uuid
from typing import AsyncIterator, Any, Optional

from langchain_core.messages import (AIMessage, BaseMessage, HumanMessage, SystemMessage,
                                     ToolMessage)
from langgraph.prebuilt import create_react_agent

from .. import identity, llm
from ..tools import COORDINATOR_TOOLS
from .context_compression import compact_messages, last_user_text, record_turn
from .prompts import build_prompt

PROTO_VERSION = "1.0"
RECURSION_LIMIT = 60


def _fid() -> str:
    return str(uuid.uuid4())


def frame(obj: dict) -> str:
    """Serialize an AG-UI event dict into an SSE frame (matches the JS encoder)."""
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


# ── AG-UI message history -> LangChain messages ────────────────────────────
def _parse_args(raw: Any) -> dict:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return {}
        try:
            out = json.loads(s)
            return out if isinstance(out, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


def _content_of(content: Any) -> str:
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


def to_langchain_messages(agents_msgs: list[dict]) -> list[BaseMessage]:
    """Convert the AG-UI message history sent by the client into LangChain messages."""
    out: list[BaseMessage] = []
    for m in agents_msgs or []:
        role = m.get("role")
        if role in ("user", "human"):
            out.append(HumanMessage(content=_content_of(m.get("content"))))
        elif role in ("system", "developer"):
            out.append(SystemMessage(content=_content_of(m.get("content"))))
        elif role in ("assistant", "ai"):
            tcs = []
            for tc in (m.get("toolCalls") or m.get("tool_calls") or []):
                fn = tc.get("function") or {}
                tcs.append({
                    "id": tc.get("id") or _fid(),
                    "name": fn.get("name") or tc.get("name") or "",
                    "args": _parse_args(fn.get("arguments") if "function" in tc else tc.get("args")),
                })
            out.append(AIMessage(content=_content_of(m.get("content")), tool_calls=tcs or []))
        elif role == "tool":
            out.append(ToolMessage(content=_content_of(m.get("content")),
                                   tool_call_id=m.get("toolCallId") or m.get("tool_call_id") or "",
                                   name=m.get("name") or ""))
        # "reasoning" / activity / other roles are not model input
    return out


# ── The run generator ──────────────────────────────────────────────────────
async def run(thread_id: str, run_id: str, run_input: dict) -> AsyncIterator[str]:
    """Yield AG-UI SSE frames for one run, streaming live from the LangGraph agent."""
    # System prompt reads the acting user via the contextvar set by the route.
    system = SystemMessage(content=build_prompt())
    lc_msgs = to_langchain_messages(run_input.get("messages") or [])
    full = [system, *lc_msgs]
    compacted = await compact_messages(full, thread_id)

    graph = create_react_agent(llm.main_model(), COORDINATOR_TOOLS)

    yield frame({"type": "RUN_STARTED", "threadId": thread_id, "runId": run_id,
                 "protocolVersion": PROTO_VERSION, "input": run_input})

    final_text = ""
    try:
        current_text_id: Optional[str] = None
        last_text_id: Optional[str] = None
        async for ev in graph.astream_events(
                {"messages": compacted}, version="v2",
                config={"recursion_limit": RECURSION_LIMIT}):
            et = ev["event"]
            node = (ev.get("metadata") or {}).get("langgraph_node")
            if node != "agent" and node != "tools":
                continue
            if et == "on_chat_model_stream" and node == "agent":
                chunk = ev["data"].get("chunk")
                content = getattr(chunk, "content", "")
                if isinstance(content, list):
                    content = _content_of(content)
                if not isinstance(content, str) or not content:
                    continue
                if current_text_id is None:
                    current_text_id = _fid()
                    yield frame({"type": "TEXT_MESSAGE_START", "messageId": current_text_id,
                                 "role": "assistant"})
                yield frame({"type": "TEXT_MESSAGE_CONTENT", "messageId": current_text_id,
                             "delta": content})
            elif et == "on_chat_model_end" and node == "agent":
                out = ev["data"].get("output")
                text = getattr(out, "content", "") or ""
                if isinstance(text, list):
                    text = _content_of(text)
                if current_text_id is not None:
                    yield frame({"type": "TEXT_MESSAGE_END", "messageId": current_text_id})
                    last_text_id = current_text_id
                    current_text_id = None
                final_text = text or final_text
                for tc in getattr(out, "tool_calls", None) or []:
                    tcid = tc.get("id") or _fid()
                    name = tc.get("name") or ""
                    parent = last_text_id or _fid()
                    yield frame({"type": "TOOL_CALL_START", "toolCallId": tcid,
                                 "toolCallName": name, "parentMessageId": parent})
                    yield frame({"type": "TOOL_CALL_ARGS", "toolCallId": tcid,
                                 "delta": json.dumps(tc.get("args", {}), ensure_ascii=False)})
                    yield frame({"type": "TOOL_CALL_END", "toolCallId": tcid})
            elif et == "on_tool_end" and node == "tools":
                out = ev["data"].get("output")
                tcid = getattr(out, "tool_call_id", "") or ""
                content = getattr(out, "content", "")
                if not isinstance(content, str):
                    try:
                        content = json.dumps(content, ensure_ascii=False, default=str)
                    except Exception:
                        content = str(content)
                yield frame({"type": "TOOL_CALL_RESULT", "messageId": _fid(),
                             "toolCallId": tcid, "content": content, "role": "tool"})
    except Exception as e:  # noqa: BLE001 - surface to the client as a run error
        import traceback
        traceback.print_exc()
        if current_text_id is not None:
            yield frame({"type": "TEXT_MESSAGE_END", "messageId": current_text_id})
        yield frame({"type": "RUN_ERROR", "message": str(e)})
        return

    yield frame({"type": "RUN_FINISHED", "threadId": thread_id, "runId": run_id,
                 "metadata": {"mastra": {"finishReason": "stop"}}})

    # Best-effort conversation record (mirrors the record hook in the old backend).
    await record_turn(identity.user_id(), thread_id, last_user_text(lc_msgs), final_text)
