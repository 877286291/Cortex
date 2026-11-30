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
import re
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

# threadId -> set of active cancel flags. CopilotKit's stop button POSTs
# ``agent/stop`` with the threadId; the route flags it and the generator below
# aborts at the next event boundary (RUN_FINISHED outcome=cancelled).
_active_cancel: dict[str, list[bool]] = {}


def register_cancel(thread_id: str) -> list[bool]:
    """Register a fresh cancel flag for this run and return it.

    If another run in the same thread is *already* flagged (stop requested before
    this run started), the new flag is set immediately so the run aborts at once.
    """
    flag: list[bool] = [False]
    if thread_id:
        if any(f[0] for f in _active_cancel.get(thread_id, [])):
            flag[0] = True  # stop requested before the run started
        _active_cancel.setdefault(thread_id, []).append(flag)
    return flag


def release_cancel(thread_id: str, flag: list[bool]) -> None:
    flags = _active_cancel.get(thread_id)
    if thread_id and flags:
        try:
            flags.remove(flag)
        except ValueError:
            pass
    if thread_id and not _active_cancel.get(thread_id):
        _active_cancel.pop(thread_id, None)


def request_stop(thread_id: str) -> None:
    for flags in _active_cancel.get(thread_id, []):
        flags[0] = True


def _file_reference_note(lc_msgs: list[BaseMessage]) -> str:
    """Resolve @path references in user messages into inlined file content.

    The frontend appends the referenced paths as plain text (the composer marks
    them with a trailing note); the agent used to have to read them via exec.
    Now each referenced file's content is folded into the system prompt so the
    model sees it without an extra tool round-trip. Returns '' when no refs.
    """
    from ..identity import user_id
    from ..files import read_text_file
    uid = user_id()
    if not uid or not lc_msgs:
        return ""
    ref_re = re.compile(r"@([A-Za-z0-9._\-][A-Za-z0-9._\-/]{0,127})")
    refs: list[str] = []
    seen: set[str] = set()
    for m in lc_msgs:
        if isinstance(m, HumanMessage) and isinstance(m.content, str):
            for ref in ref_re.findall(m.content):
                if ref not in seen:
                    seen.add(ref)
                    refs.append(ref)
    if not refs:
        return ""
    blocks = []
    for ref in refs[:5]:  # cap the injection at 5 files
        try:
            out = read_text_file(uid, ref, 1, 10**6)
            content = out.get("content") or ""
        except Exception:
            blocks.append(f"### {ref}\n（文件不存在或不可读）")
            continue
        lines = [l[2:] if l and l[0].isdigit() and l[1] == "|" else l for l in content.split("\n")]
        text = "\n".join(lines)
        if len(text) > 12_000:
            text = text[:12_000] + "\n…（已截断）"
        blocks.append(f"### {ref}\n{text}")
    return (
        "\n\n# 工作区文件引用（用户在消息中 @ 引用，内容已注入，直接基于它作答；"
        "内容若被截断或仍不够，可再用 read/exec 补全）：\n\n" + "\n\n".join(blocks))


async def run(thread_id: str, run_id: str, run_input: dict) -> AsyncIterator[str]:
    """Yield AG-UI SSE frames for one run, streaming live from the LangGraph agent."""
    # System prompt reads the acting user via the contextvar set by the route.
    lc_msgs = to_langchain_messages(run_input.get("messages") or [])
    # Fold any @-referenced workspace files into the system prompt (the model
    # requires the system message at the very front — so we append here, not after).
    ref_note = await asyncio.to_thread(_file_reference_note, lc_msgs)
    system = SystemMessage(content=build_prompt() + ref_note)
    full = [system, *lc_msgs]
    compacted = await compact_messages(full, thread_id)

    graph = create_react_agent(llm.main_model(), COORDINATOR_TOOLS)

    cancel_flag = register_cancel(thread_id)  # shared with request_stop()

    yield frame({"type": "RUN_STARTED", "threadId": thread_id, "runId": run_id,
                 "protocolVersion": PROTO_VERSION, "input": run_input})

    state = {"text_id": None, "last_text_id": None, "reasoning_id": None, "final_text": ""}

    def _text_end():
        if state["text_id"] is not None:
            state["last_text_id"] = state["text_id"]
            state["text_id"] = None
            return frame({"type": "TEXT_MESSAGE_END", "messageId": state["last_text_id"]})
        return None

    def _reasoning_end():
        if state["reasoning_id"] is not None:
            mid = state["reasoning_id"]
            state["reasoning_id"] = None
            return frame({"type": "REASONING_END", "messageId": mid})
        return None

    def _finish(outcome="stop"):
        md = {"mastra": {"finishReason": outcome}}
        ev = {"type": "RUN_FINISHED", "threadId": thread_id, "runId": run_id,
              "metadata": md}
        if outcome == "cancelled":
            ev["outcome"] = {"type": "cancelled"}
        return frame(ev)

    succeeded = False
    try:
        async for ev in graph.astream_events(
                {"messages": compacted}, version="v2",
                config={"recursion_limit": RECURSION_LIMIT}):
            if cancel_flag[0]:
                rend = _reasoning_end()
                if rend:
                    yield rend
                end = _text_end()
                if end:
                    yield end
                yield _finish("cancelled")
                return
            et = ev["event"]
            node = (ev.get("metadata") or {}).get("langgraph_node")
            if node != "agent" and node != "tools":
                continue
            if et == "on_chat_model_stream" and node == "agent":
                chunk = ev["data"].get("chunk")
                # Chain-of-thought (vLLM `reasoning_content`, surfaced by the
                # llm.py patch) — streamed as its own REASONING_* block.
                rc = (getattr(chunk, "additional_kwargs", None) or {}).get("reasoning_content") or ""
                if rc:
                    if state["reasoning_id"] is None:
                        state["reasoning_id"] = _fid()
                        yield frame({"type": "REASONING_START", "messageId": state["reasoning_id"]})
                    yield frame({"type": "REASONING_CONTENT", "messageId": state["reasoning_id"],
                                 "delta": rc})
                content = getattr(chunk, "content", "")
                if isinstance(content, list):
                    content = _content_of(content)
                if not isinstance(content, str) or not content:
                    continue
                if state["text_id"] is None:
                    state["text_id"] = _fid()
                    yield frame({"type": "TEXT_MESSAGE_START", "messageId": state["text_id"],
                                 "role": "assistant"})
                yield frame({"type": "TEXT_MESSAGE_CONTENT", "messageId": state["text_id"],
                             "delta": content})
            elif et == "on_chat_model_end" and node == "agent":
                rend = _reasoning_end()
                if rend:
                    yield rend
                out = ev["data"].get("output")
                text = getattr(out, "content", "") or ""
                if isinstance(text, list):
                    text = _content_of(text)
                if state["text_id"] is not None:
                    yield _text_end()
                    state["text_id"] = None
                state["final_text"] = text or state["final_text"]
                for tc in getattr(out, "tool_calls", None) or []:
                    tcid = tc.get("id") or _fid()
                    name = tc.get("name") or ""
                    parent = state["last_text_id"] or _fid()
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
        end = _text_end()
        if end:
            yield end
        yield _finish("stop")
        succeeded = True
    except Exception as e:  # noqa: BLE001 - surface to the client as a run error
        import traceback
        traceback.print_exc()
        rend = _reasoning_end()
        if rend:
            yield rend
        if state["text_id"] is not None:
            yield frame({"type": "TEXT_MESSAGE_END", "messageId": state["text_id"]})
        yield frame({"type": "RUN_ERROR", "message": str(e)})
    finally:
        # release the cancel slot on every exit path (finish / error / client abort)
        release_cancel(thread_id, cancel_flag)

    if succeeded:
        # Best-effort conversation record (mirrors the record hook in the old backend).
        await record_turn(identity.user_id(), thread_id, last_user_text(lc_msgs), state["final_text"])
