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
import contextlib
import json
import logging
import re
import time
import uuid

_log = logging.getLogger("cortex.coordinator")
from typing import AsyncIterator, Any

from langchain_core.messages import (AIMessage, BaseMessage, HumanMessage, SystemMessage,
                                     ToolMessage)
from langgraph.prebuilt import ToolNode, create_react_agent

from .. import approval, command_safety, config, files, identity, llm
from ..tools import COORDINATOR_TOOLS
from .auto_memory import fire_auto_remember
from .context_compression import compact_messages, last_user_text, record_turn
from .prompts import build_prompt

PROTO_VERSION = "1.0"
RECURSION_LIMIT = 60

# Candidate = text after an @ up to the next @ or line break (see
# _resolve_ref_candidate for how a real path may contain spaces).
_REF_RE = re.compile(r"@([^\n@]+)")

# Sent when the model ends a turn with thinking only (no text, no tool
# calls) — a recurring failure mode of thinking models in long agent
# contexts (observed: 100s+ of reasoning, then an empty final message, so
# the user gets a "思考了 N 秒" block with no answer). One re-run from the
# exact state of the failed pass with this nudge recovers a real answer.
_EMPTY_ANSWER_NUDGE = (
    "你上一条回复只有思考过程，没有输出正文。"
    "请基于以上完整上下文继续完成任务（必要时可调用工具），"
    "并务必输出最终答复正文，不要只输出思考过程。"
)


def _fid() -> str:
    return str(uuid.uuid4())


def frame(obj: dict) -> str:
    """Serialize an AG-UI event dict into an SSE frame (matches the JS encoder)."""
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


HEARTBEAT_S = 10


async def _heartbeat(stream: AsyncIterator, interval: float = HEARTBEAT_S):
    """Re-emit events from ``stream`` interleaved with SSE comment keep-alives.

    A tool can block the graph for a long time with no events — most notably an
    approval-gated ``exec`` waiting for the user, but also slow commands or a
    busy model. A ~30s-idle proxy (the Next dev rewrites proxy) then drops the
    connection and the client sees a network error. A comment line every
    ``interval`` seconds keeps the stream alive; it is not a protocol event
    (the frontend skips non-``data:`` lines) and is not recorded in thread
    history (the bridge only records JSON ``data:`` frames).
    """
    q: "asyncio.Queue[tuple[str, Any]]" = asyncio.Queue()

    async def feed():
        try:
            async for ev in stream:
                await q.put(("event", ev))
        except Exception as exc:
            # A broken stream must surface to the consumer as an error, not
            # masquerade as a clean end — otherwise run() would finish the
            # crashed run with RUN_FINISHED (no RUN_ERROR, no tool result)
            # and the exception would be silently lost in this task.
            await q.put(("error", exc))
        finally:
            await q.put(("end", None))

    async def beat():
        while True:
            await asyncio.sleep(interval)
            await q.put(("hb", None))

    feeder = asyncio.create_task(feed())
    beater = asyncio.create_task(beat())
    try:
        while True:
            kind, ev = await q.get()
            if kind == "end":
                break
            if kind == "error":
                raise ev
            yield ": keepalive\n\n" if kind == "hb" else ev
    finally:
        beater.cancel()
        if not feeder.done():
            feeder.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await feeder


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


def _resolve_ref_candidate(
    uid: str,
    cand: str,
    norm_index: dict[str, str],
    root,
) -> str | None:
    """Turn the text after an '@' into a workspace-relative ref, or None.

    ``cand`` runs to the next '@'/line break, so it usually trails free text
    ("@docs/ 文件夹里有什么"). Resolution, in order:
      1. the candidate IS the path (trailing whitespace stripped);
      2. the path is a space-cut prefix of the candidate, compared
         whitespace-insensitively — folder names may contain spaces (and the
         user may have typed extra/missing ones);
      3. the legacy no-space token, so an unknown ref still gets the
         "路径无效" note exactly as before.
    """
    if not cand or cand[0].isspace():
        return None
    c = cand.rstrip()
    if root is not None:
        try:
            abs_path = files.resolve_in_workspace(uid, c)
        except ValueError:
            abs_path = None
        if abs_path is not None and abs_path != root and abs_path.exists():
            return files.to_rel_path(root, abs_path)
    cut = c
    while True:
        # a folder ref is serialized with a trailing "/" — strip it for the
        # tree lookup (the tree stores bare relative paths)
        base = cut.rstrip("/")
        rel = norm_index.get("".join(base.split()))
        if rel is not None:
            return rel
        i = base.rfind(" ")
        if i <= 0:
            break
        cut = base[:i]
    m = re.match(r"[\w.\-/]{1,128}", c)
    return m.group(0) if m else None


def _file_reference_note(lc_msgs: list[BaseMessage]) -> str:
    """Resolve @path references in user messages into inlined content.

    The frontend appends the referenced paths as plain text (the composer marks
    them with a trailing note); the agent used to have to read them via exec.
    Now each referenced file's content — or, for a folder ref, a recursive
    file listing — is folded into the system prompt so the model sees it
    without an extra tool round-trip. Returns '' when no refs.
    """
    from ..files import (
        list_workspace_dir,
        list_workspace_rel_paths,
        read_text_file,
        resolve_in_workspace,
        to_rel_path,
        workspace_root,
    )
    from ..identity import user_id
    uid = user_id()
    if not uid or not lc_msgs:
        return ""
    # Collect @ref candidates first: when the user's messages contain no @ at
    # all there is nothing to inline and the workspace-tree walk below can be
    # skipped entirely (it runs on every run, most messages have no refs).
    cands: list[str] = []
    for m in lc_msgs:
        if isinstance(m, HumanMessage) and isinstance(m.content, str) and "@" in m.content:
            cands.extend(_REF_RE.findall(m.content))
    if not cands:
        return ""
    try:
        root = workspace_root(uid).resolve()
    except Exception:
        root = None
    norm_index: dict[str, str] = {}
    if root is not None:
        for rel in list_workspace_rel_paths(uid):
            norm_index.setdefault("".join(rel.split()), rel)
    refs: list[str] = []
    seen: set[str] = set()
    for cand in cands:
        ref = _resolve_ref_candidate(uid, cand, norm_index, root)
        if ref and ref not in seen:
            seen.add(ref)
            refs.append(ref)
    if not refs:
        return ""
    blocks = []
    for ref in refs[:5]:  # cap the injection at 5 refs
        try:
            abs_path = resolve_in_workspace(uid, ref)
        except Exception:
            blocks.append(f"### {ref}\n（路径无效或不存在）")
            continue
        if abs_path.is_dir():
            # Folder ref -> inject a recursive listing so the model knows what
            # is inside and can read/exec the specific files it needs.
            entries = list_workspace_dir(uid, ref, max_entries=200)
            lines = [
                f"{e['rel']}/" if e["is_dir"] else f"{e['rel']}  ({e['size']} bytes)"
                for e in entries
            ]
            listing = "\n".join(lines) or "（空文件夹）"
            label = ref.rstrip("/") or "/"
            blocks.append(f"### {label}/（文件夹引用，内容清单如下；需要具体文件请用 read/exec 打开）：\n{listing}")
            continue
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


def _skill_note(lc_msgs: list[BaseMessage]) -> str:
    """System-prompt section when the latest user message invokes a skill (/name …).

    Known skill -> its instructions get injected (the model follows them this
    turn); unknown /name -> the model is told the skill is missing and what
    exists. No command -> '' (nothing to inject).
    """
    from .. import skills

    uid = identity.user_id()
    if not uid or not lc_msgs:
        return ""
    return skills.skill_prompt_section(uid, last_user_text(lc_msgs) or "")


def _tool_error_message(e: Exception) -> str:
    """ToolNode error handler: turn a tool exception into the model's tool result.

    The `Exception` annotation (see ToolNode._infer_handled_types) means every
    tool error is handled this way — the run keeps going and the model sees
    the failure and can retry with corrected arguments.
    """
    return f"工具执行失败（{type(e).__name__}）：{e}\n请检查参数后重试。"


async def run(thread_id: str, run_id: str, run_input: dict) -> AsyncIterator[str]:
    """Yield AG-UI SSE frames for one run, streaming live from the LangGraph agent."""
    # System prompt reads the acting user via the contextvar set by the route.
    identity.set_thread_id(thread_id)  # tools (approval gate) read it the same way
    # "自动授权" toggle from the composer: when on, gated tools (exec) run
    # without the in-chat approval card for this run.
    identity.set_auto_approve(bool(run_input.get("autoApprove")))
    # Model pinned by the composer's picker (route-validated against
    # config.MODEL_CHOICES); unset falls back to the deployment default.
    llm.set_run_model(run_input.get("model") or None)
    # Thinking controls from the composer's picker (route-validated against
    # config.THINKING_EFFORT_CHOICES): enableThinking (bool) + thinkingEffort.
    # Absent/None → no bind → provider default (current behaviour preserved).
    llm.set_run_thinking(run_input.get("enableThinking"),
                         run_input.get("thinkingEffort") or None)
    lc_msgs = to_langchain_messages(run_input.get("messages") or [])
    # Fold any @-referenced workspace files and an active skill command into the
    # system prompt (the model requires the system message at the very front —
    # so we append here, not after).
    # build_prompt reads USER.md and scans the skill dirs — run all three
    # disk-bound prompt pieces in parallel worker threads instead of
    # sequentially on the event loop.
    ref_note, skill_note, base_prompt = await asyncio.gather(
        asyncio.to_thread(_file_reference_note, lc_msgs),
        asyncio.to_thread(_skill_note, lc_msgs),
        asyncio.to_thread(build_prompt),
    )
    system = SystemMessage(content=base_prompt + ref_note + skill_note)
    full = [system, *lc_msgs]
    compacted = await compact_messages(full, thread_id)

    # Tools run behind an error handler: a tool that raises (bad path, file
    # gone mid-run, ...) returns the error to the model as its tool result so
    # the agent can fix the call and continue, instead of the exception
    # escaping the graph and killing the whole run mid-stream.
    graph = create_react_agent(
        llm.main_model(),
        ToolNode(COORDINATOR_TOOLS, handle_tool_errors=_tool_error_message),
    )

    cancel_flag = register_cancel(thread_id)  # shared with request_stop()

    # Wall-clock start of the whole run (model turns + tool calls + any
    # approval wait). Stamped on RUN_STARTED and echoed in RUN_FINISHED /
    # RUN_ERROR so the client can show a live "已运行 N 秒" and a final
    # "耗时 N 秒" — and so agent/connect replay restores the real duration
    # instead of timing the instant of the replay.
    run_started_ms = int(time.time() * 1000)

    yield frame({"type": "RUN_STARTED", "threadId": thread_id, "runId": run_id,
                 "protocolVersion": PROTO_VERSION, "input": run_input,
                 "metadata": {"runStartedAt": run_started_ms}})

    state = {
        "text_id": None, "last_text_id": None, "reasoning_id": None, "final_text": "",
        "last_output_empty": False,
        # Wall-clock timing of the current reasoning block (epoch ms) so the
        # client — live AND on agent/connect replay — can show the real
        # "思考了 N 秒" instead of timing the instant replay.
        "reasoning_started_at": None,
        "reasoning_first_at": None, "reasoning_last_end_at": None,
        "reasoning_parts": [],
        # Per-turn reasoning segments (the model thinks once per ReAct
        # turn): each closed block appends {text, startedAt, endedAt}.
        # Persisted with the turn so agent/connect replay after a backend
        # restart restores ONE thinking block per turn (the client renders
        # one card per round) instead of one crammed blob.
        "reasoning_segments": [],
        "reasoning_block_parts": [],
        # Id of the reasoning block closed by the CURRENT model turn,
        # stamped on this turn's TOOL_CALL_START frames (reasoningBlockId)
        # so the client folds the turn's preamble into the right card.
        "turn_reasoning_id": None,
    }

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
            state["turn_reasoning_id"] = mid
            ev = {"type": "REASONING_END", "messageId": mid}
            started = state["reasoning_started_at"]
            if started is not None:
                ended = int(time.time() * 1000)
                state["reasoning_started_at"] = None
                state["reasoning_last_end_at"] = ended
                # Keep this turn's block as its own segment (per-turn
                # replay + the client's per-round thinking cards).
                text = "".join(state["reasoning_block_parts"]).strip()
                if text:
                    state["reasoning_segments"].append(
                        {"text": text, "startedAt": started, "endedAt": ended})
                state["reasoning_block_parts"] = []
                ev["metadata"] = {"reasoningStartedAt": started, "reasoningEndedAt": ended,
                                  "reasoningDurationMs": max(0, ended - started)}
            return frame(ev)
        return None

    def _finish(outcome="stop"):
        md = {"mastra": {"finishReason": outcome}}
        # Wall-clock end of the run's thinking activity: narration-only runs
        # (no REASONING_* frames) open the client's "思考了 N 秒" timer on the
        # first TOOL_CALL_START with a client-side Date.now(), which survives
        # no replay — stamping the end here lets agent/connect replay close
        # that timer with the real time instead of the replay instant (which
        # renders as "思考了 1 秒" for every block after a page refresh).
        # Runs that had REASONING_* frames already closed their timer, so the
        # client ignores this for them.
        md["reasoningEndedAt"] = int(time.time() * 1000)
        # Whole-run timing (see run_started_ms): the client's "耗时" indicator.
        md["runStartedAt"] = run_started_ms
        md["runEndedAt"] = md["reasoningEndedAt"]
        md["runDurationMs"] = max(0, md["runEndedAt"] - run_started_ms)
        ev = {"type": "RUN_FINISHED", "threadId": thread_id, "runId": run_id,
              "metadata": md}
        if outcome == "cancelled":
            ev["outcome"] = {"type": "cancelled"}
        return frame(ev)

    succeeded = False
    try:
        # The run's message state as it grows (input + every model turn and
        # tool result, captured from the events below). If the model ends the
        # pass with an empty answer, the nudge pass continues from EXACTLY
        # this state — it keeps every file the agent already read.
        run_msgs: list[BaseMessage] = list(compacted)

        async def _pass(msgs: list[BaseMessage]):
            # _heartbeat keeps the SSE alive while a tool blocks (approval
            # waits can idle the stream for minutes); it also lets stop()
            # land within ~10s.
            async for ev in _heartbeat(graph.astream_events(
                    {"messages": msgs}, version="v2",
                    config={"recursion_limit": RECURSION_LIMIT})):
                yield ev

        async def _run_passes():
            async for ev in _pass(compacted):
                yield ev
            # Empty-answer recovery: the model closed its turn with thinking
            # only (no text, no tool calls). Re-run once from the failed
            # pass's state with a nudge; if that pass also ends empty the
            # check after the loop raises.
            if not cancel_flag[0] and state["last_output_empty"]:
                state["last_output_empty"] = False
                async for ev in _pass(run_msgs + [HumanMessage(content=_EMPTY_ANSWER_NUDGE)]):
                    yield ev

        async for ev in _run_passes():
            if cancel_flag[0]:
                rend = _reasoning_end()
                if rend:
                    yield rend
                end = _text_end()
                if end:
                    yield end
                yield _finish("cancelled")
                return
            if isinstance(ev, str):
                # _heartbeat keepalive comment — forward verbatim, not an event.
                yield ev
                continue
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
                        state["reasoning_block_parts"] = []  # fresh turn block
                        now_ms = int(time.time() * 1000)
                        state["reasoning_started_at"] = now_ms
                        if state["reasoning_first_at"] is None:
                            state["reasoning_first_at"] = now_ms
                        yield frame({"type": "REASONING_START", "messageId": state["reasoning_id"],
                                     "metadata": {"reasoningStartedAt": now_ms}})
                    state["reasoning_parts"].append(rc)
                    state["reasoning_block_parts"].append(rc)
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
                # A model output with neither text nor tool calls ends the
                # ReAct loop having given the user NOTHING — the run would
                # "succeed" with a silent empty turn (no answer, and the
                # durable record keeps a ghost turn that replays as a stuck
                # empty bubble). Remember it so the end of the run can fail
                # loudly instead.
                state["last_output_empty"] = not (
                    (text or "").strip() or getattr(out, "tool_calls", None))
                # Grow the run's message state (for the empty-answer nudge)
                # and log enough to diagnose "thinking with no answer":
                # content size, tool count and token usage per model turn.
                run_msgs.append(out)
                _log.info(
                    "agent turn end: thread=%s content=%dB tools=%d usage=%s",
                    thread_id, len(text or ""),
                    len(getattr(out, "tool_calls", None) or []),
                    getattr(out, "usage_metadata", None),
                )
                for tc in getattr(out, "tool_calls", None) or []:
                    tcid = tc.get("id") or _fid()
                    name = tc.get("name") or ""
                    parent = state["last_text_id"] or _fid()
                    # Wall-clock start for the "思考了 N 秒" timer: the client
                    # uses it only when no REASONING_START opened one earlier,
                    # i.e. exactly the narration-only case where the live run
                    # fell back to client-side Date.now(). Replayed verbatim on
                    # agent/connect, the duration survives a page refresh.
                    yield frame({"type": "TOOL_CALL_START", "toolCallId": tcid,
                                 "toolCallName": name, "parentMessageId": parent,
                                 "metadata": {"reasoningStartedAt": int(time.time() * 1000),
                                              # The turn's just-closed reasoning block
                                              # (None when the turn emitted no reasoning):
                                              # the client folds this turn's preamble
                                              # into THAT round's thinking card.
                                              "reasoningBlockId": state["turn_reasoning_id"]}})
                    yield frame({"type": "TOOL_CALL_ARGS", "toolCallId": tcid,
                                 "delta": json.dumps(tc.get("args", {}), ensure_ascii=False)})
                    yield frame({"type": "TOOL_CALL_END", "toolCallId": tcid})
                    # Human-in-the-loop: gated tools ask the user before running.
                    # The frame must go out before the tools node starts, because
                    # the blocked tool only resumes once the user decides.
                    # Only DANGEROUS exec commands gate: read-only ones (ls, cat,
                    # git status, ...) run straight through — the tool enforces
                    # the same check (command_safety.is_gated). The composer's
                    # "自动授权" toggle skips the gate for the whole run.
                    if (name in config.APPROVAL_TOOLS
                            and not identity.auto_approve()
                            and command_safety.is_gated(name, tc.get("args") or {})):
                        tc_args = tc.get("args") or {}
                        approval.register(identity.user_id(), thread_id, tcid, name, tc_args)
                        yield frame({"type": "TOOL_APPROVAL_REQUEST", "toolCallId": tcid,
                                     "toolCallName": name, "args": tc_args})
                    if name in config.QUESTION_TOOLS:
                        tc_args = tc.get("args") or {}
                        approval.register(identity.user_id(), thread_id, tcid, name, tc_args)
                        yield frame({"type": "TOOL_QUESTION_REQUEST", "toolCallId": tcid,
                                     "toolCallName": name, "args": tc_args})
                # Next model turn must not re-stamp THIS turn's reasoning block.
                state["turn_reasoning_id"] = None
            elif et == "on_tool_error" and node == "tools":
                # The tool raised; the ToolNode's error handler feeds the
                # failure back to the model (the run continues) but langgraph
                # emits no on_tool_end for it. Mirror the error as the call's
                # result so the recorded frame history stays a complete
                # call/result pair (replayed to the model on the next turn)
                # and the client's tool entry doesn't dangle without output.
                tdata = ev.get("data") or {}
                tcid = tdata.get("tool_call_id") or ""
                if tcid:
                    yield frame({"type": "TOOL_CALL_RESULT", "messageId": _fid(),
                                 "toolCallId": tcid,
                                 "content": f"工具执行失败：{tdata.get('error')}",
                                 "role": "tool"})
            elif et == "on_tool_end" and node == "tools":
                out = ev["data"].get("output")
                run_msgs.append(out)  # keep tool results for the nudge pass
                tcid = getattr(out, "tool_call_id", "") or ""
                tool_name = getattr(out, "name", "") or ""
                content = getattr(out, "content", "")
                raw_content = content
                if isinstance(content, list):
                    # Multimodal tool result (browser screenshots): the image
                    # blocks go to the model only; the client gets the text.
                    content = "".join(
                        p.get("text", "") if isinstance(p, dict)
                        else (p if isinstance(p, str) else "")
                        for p in content)
                elif not isinstance(content, str):
                    try:
                        content = json.dumps(content, ensure_ascii=False, default=str)
                    except Exception:
                        content = str(content)
                yield frame({"type": "TOOL_CALL_RESULT", "messageId": _fid(),
                             "toolCallId": tcid, "content": content, "role": "tool"})
                # Mirror the TODO checklist to the client as a dedicated frame
                # (the conversation's TodoCard renders it live; frame-history
                # replay keeps it fresh on reconnect). raw_content is the
                # tool's dict before it was stringified for TOOL_CALL_RESULT.
                if tool_name == "todo" and isinstance(raw_content, dict) \
                        and isinstance(raw_content.get("todos"), list):
                    yield frame({"type": "TODO_UPDATE",
                                 "todos": raw_content["todos"],
                                 "remaining": raw_content.get("remaining", 0)})
        # The loop ended because the model's last output had no tool calls —
        # if it had no text either, the user received a silent empty turn.
        # Raise so the existing error path emits RUN_ERROR (and the turn is
        # NOT recorded — the question stays clean for a one-click retry).
        if state["last_output_empty"]:
            raise RuntimeError("模型返回了空回复，请重试")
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
        # Same wall-clock close as _finish: an errored narration-only run would
        # otherwise replay with its thinking timer collapsing to the replay
        # instant ("思考了 1 秒").
        _err_ended = int(time.time() * 1000)
        yield frame({"type": "RUN_ERROR", "message": str(e),
                     "metadata": {"reasoningEndedAt": _err_ended,
                                  "runStartedAt": run_started_ms,
                                  "runEndedAt": _err_ended,
                                  "runDurationMs": max(0, _err_ended - run_started_ms)}})
    finally:
        # release the cancel slot on every exit path (finish / error / client abort)
        release_cancel(thread_id, cancel_flag)
        # Unstick any approval-gated tool still waiting (run ended/cancelled).
        approval.reject_all(identity.user_id(), thread_id)

    if succeeded:
        uid = identity.user_id()
        user_text = last_user_text(lc_msgs)
        # A regenerate run re-answers an EXISTING user turn: recording it
        # again would duplicate the user bubble in durable replay and
        # re-fire auto-memory on identical text. (The replaced reply's
        # frame-history cleanup lives in agui_bridge.drop_last_run.)
        if not run_input.get("regenerate"):
            # Best-effort conversation record (mirrors the record hook in the
            # old backend). The run's reasoning + its wall-clock bounds are
            # persisted too, so agent/connect replay (after a refresh or
            # restart) restores the thinking block with its real duration.
            await record_turn(uid, thread_id, user_text, state["final_text"],
                              reasoning="".join(state["reasoning_parts"]) or None,
                              reasoning_started_at=state["reasoning_first_at"],
                              reasoning_ended_at=state["reasoning_last_end_at"],
                              reasoning_segments=[s for s in state["reasoning_segments"]
                                                  if s.get("text")] or None)
            # Best-effort automatic long-term memory: capture durable personal
            # facts into USER.md in the background (non-blocking, failures
            # logged only).
            fire_auto_remember(uid, user_text)
