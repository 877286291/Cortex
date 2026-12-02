"""AG-UI single-route bridge: the ``POST /copilotkit`` endpoint.

CopilotKit v2 mounts the runtime in *single-route* mode: every request is a JSON
envelope ``{ method, params, body }`` POSTed to one path. This module dispatches the
methods the frontend uses (``agent/run``, ``agent/connect``, ``info``), streams the
``agent/run``/``agent/connect`` responses as SSE, and keeps a per-thread raw-event
history so ``agent/connect`` can replay a thread's full conversation verbatim
(captured behavior of the old backend: replay accumulates across runs).
"""
from __future__ import annotations

import asyncio
import json
from collections import OrderedDict
from typing import AsyncIterator, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

from . import approval, identity, skills, stores
from .acting import resolve_identity
from .agents.coordinator import frame, request_stop, run as run_agent

router = APIRouter()

# Methods the single-route endpoint accepts (mirrors @copilotkit/runtime single-route).
_VALID_METHODS = {
    "agent/run", "agent/suggest", "agent/connect", "agent/stop", "info",
    "inspector/metadata", "inspector/learning", "transcribe", "resource/request",
}
_AGENT_ID = "coordinatorAgent"


# ── Per-thread raw-event history (for agent/connect replay) ────────────────
class ThreadHistory:
    """threadId -> list of raw AG-UI event dicts (verbatim frames, accumulated per run)."""

    def __init__(self, max_threads: int = 2000, max_frames: int = 4000):
        self._events: "OrderedDict[str, list[dict]]" = OrderedDict()
        self._max_threads = max_threads
        self._max_frames = max_frames

    def append(self, thread_id: str, events: list[dict]) -> None:
        if not thread_id:
            return
        bucket = self._events.setdefault(thread_id, [])
        bucket.extend(events)
        if len(bucket) > self._max_frames:
            del bucket[: len(bucket) - self._max_frames]
        self._events.move_to_end(thread_id)
        if len(self._events) > self._max_threads:
            self._events.popitem(last=False)

    def get(self, thread_id: str) -> list[dict]:
        return list(self._events.get(thread_id, []))


HISTORY = ThreadHistory()


def _parse_envelope(body: bytes) -> dict:
    try:
        return json.loads(body) if body else {}
    except json.JSONDecodeError:
        return {}


def _sse_response(gen) -> StreamingResponse:
    return StreamingResponse(
        gen,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


def _info_response() -> dict:
    agent = {
        "name": _AGENT_ID,
        "description": "",
        "className": "i",
        "capabilities": {
            "identity": {"type": "mastra", "name": _AGENT_ID},
            "tools": {"supported": True, "clientProvided": True},
            "reasoning": {"streaming": True},
            "humanInTheLoop": {"supported": True, "interrupts": True, "approvals": True,
                               "questions": True},
        },
    }
    return {
        "version": "1.87.0",
        "agents": {_AGENT_ID: agent},
        "audioFileTranscriptionEnabled": False,
        "mode": "sse",
        "threadEndpoints": {"list": False, "inspect": False, "mutations": False,
                            "realtimeMetadata": False},
        "singleRoute": {"resourceOperations": True,
                        "threadEndpoints": {"list": False, "inspect": True,
                                            "mutations": False, "realtimeMetadata": False}},
        "suggestions": True,
        "a2uiEnabled": False,
        "openGenerativeUIEnabled": False,
        "telemetryDisabled": False,
    }


def _text_message_frames(message_id: str, role: str, text: str) -> list[dict]:
    return [
        {"type": "TEXT_MESSAGE_START", "messageId": message_id, "role": role},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": message_id, "delta": text},
        {"type": "TEXT_MESSAGE_END", "messageId": message_id},
    ]


def _assistant_turn_frames(message_id: str, turn: dict, thread_id: str = "") -> list[dict]:
    """Frames for one durable assistant turn: a bounded replay of its run.

    Reconstructed from the JSONL record once the in-memory frame buffer is
    gone (backend restart). Each turn is wrapped in RUN_STARTED/RUN_FINISHED
    boundaries: the frontend reducer opens a fresh "activity" block per run,
    so a boundary-less replay folds every turn's reasoning into the FIRST
    block and its "思考了 N 秒" timer spans the whole history (observed as
    "思考了 7 万秒" on a thread whose turns were hours apart). The REASONING_*
    frames carry the run's original wall-clock bounds so the client restores
    the real duration instead of timing the instant of replay. Mirrors the
    live ordering (reasoning -> text, distinct message ids) so the render
    matches a live run.
    """
    run_id = f"{message_id}-run"
    frames: list[dict] = [{"type": "RUN_STARTED", "threadId": thread_id, "runId": run_id}]
    reasoning = (turn.get("reasoning") or "").strip()
    if reasoning:
        md: dict = {}
        started = turn.get("reasoningStartedAt") or 0
        ended = turn.get("reasoningEndedAt") or 0
        if started:
            md["reasoningStartedAt"] = int(started)
        if ended:
            md["reasoningEndedAt"] = int(ended)
        rmid = f"{message_id}-r"
        start_ev = {"type": "REASONING_START", "messageId": rmid}
        end_ev = {"type": "REASONING_END", "messageId": rmid}
        if md:
            start_ev["metadata"] = dict(md)
            end_ev["metadata"] = dict(md)
        frames.extend([
            start_ev,
            {"type": "REASONING_CONTENT", "messageId": rmid, "delta": reasoning},
            end_ev,
        ])
    if (turn.get("text") or "").strip():
        frames.extend(_text_message_frames(message_id, "assistant", turn["text"]))
    fin: dict = {"type": "RUN_FINISHED", "threadId": thread_id, "runId": run_id}
    ended = turn.get("reasoningEndedAt") or 0
    if ended:
        # Closes the block's timer with the real wall-clock end (narration-
        # only turns without REASONING_END still get a correct duration).
        fin["metadata"] = {"reasoningEndedAt": int(ended)}
    frames.append(fin)
    return frames


def _user_turn_frames(run_input: dict) -> list[dict]:
    """Frames for the user turn that starts this run.

    The agent stream only carries *assistant* frames, so the user's own message
    must be recorded explicitly — otherwise ``agent/connect`` replay renders the
    thread without the user bubbles. The frontend appends the new user message
    last in ``messages``, so the last user-role entry is the new turn.
    """
    for msg in reversed(run_input.get("messages") or []):
        if msg.get("role") != "user":
            continue
        text = msg.get("content") or ""
        if not text.strip():
            return []
        mid = msg.get("id") or "user-turn"
        return _text_message_frames(mid, "user", text)
    return []


async def _seed_history_from_store(thread_id: str) -> None:
    """Backfill an empty in-memory bucket from the durable turns.

    After a process restart the frame buffer is gone; without this, the first
    new run would create a bucket holding only that run's frames and the
    pre-restart turns would silently drop out of ``agent/connect`` replay.
    """
    if HISTORY.get(thread_id):
        return
    uid = identity.user_id()
    if not uid or not thread_id:
        return
    frames: list[dict] = []
    for i, turn in enumerate(await asyncio.to_thread(stores.thread_turns, uid, thread_id), 1):
        if turn["role"] == "user":
            if (turn.get("text") or "").strip():
                frames.extend(_text_message_frames(f"hist-{i}", "user", turn["text"]))
        else:
            frames.extend(_assistant_turn_frames(f"hist-{i}", turn, thread_id))
    if frames:
        HISTORY.append(thread_id, frames)


async def _run_stream(thread_id: str, run_id: str, run_input: dict) -> AsyncIterator[str]:
    """Stream one run live, recording every frame into the thread history for replay."""
    await _seed_history_from_store(thread_id)
    recorded: list[dict] = list(_user_turn_frames(run_input))
    async for chunk in run_agent(thread_id, run_id, run_input):
        raw = chunk[len("data: "):].strip()
        if raw:
            try:
                recorded.append(json.loads(raw))
            except json.JSONDecodeError:
                pass
        yield chunk
    HISTORY.append(thread_id, recorded)


async def _connect_stream(thread_id: str, _run_id: str) -> AsyncIterator[str]:
    """Replay a thread's stored history verbatim; unknown thread -> empty stream.

    The in-memory frame buffer is the primary source (it carries the full AG-UI
    frame sequence incl. tool calls). When it's empty — fresh process / container
    restart, or a thread that only predates this process — fall back to the
    durable conversation records (user/assistant text turns) so the sidebar's
    conversations still render after a backend restart.
    """
    events = HISTORY.get(thread_id)
    if events:
        for ev in events:
            yield frame(ev)
        return
    uid = identity.user_id()
    if not uid or not thread_id:
        return
    msg_id = 0
    for turn in await asyncio.to_thread(stores.thread_turns, uid, thread_id):
        msg_id += 1
        mid = f"hist-{msg_id}"
        if turn["role"] == "user":
            if not (turn.get("text") or "").strip():
                continue
            yield frame({"type": "TEXT_MESSAGE_START", "messageId": mid, "role": "user"})
            yield frame({"type": "TEXT_MESSAGE_CONTENT", "messageId": mid, "delta": turn["text"]})
            yield frame({"type": "TEXT_MESSAGE_END", "messageId": mid})
        else:
            for ev in _assistant_turn_frames(mid, turn, thread_id):
                yield frame(ev)


@router.post("/copilotkit")
async def copilotkit(request: Request):
    # The frontend proxies /copilotkit same-origin; resolve the acting user from the
    # session cookie so the agent's tools + conversation record scope to the right
    # workspace. Login is mandatory — unauthenticated requests are rejected with 401.
    ident = resolve_identity(request)
    if ident is None:
        return JSONResponse({"error": "authentication_required",
                             "message": "登录已过期或未登录，请先登录"}, status_code=401)
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)

    if "application/json" not in request.headers.get("content-type", ""):
        return JSONResponse({"error": "invalid_request",
                             "message": "Single-route endpoint expects JSON payloads"}, status_code=415)
    envelope = _parse_envelope(await request.body())
    method = envelope.get("method")
    if method not in _VALID_METHODS:
        return JSONResponse({"error": "Not found", "method": method}, status_code=404)
    body = envelope.get("body") or {}

    if method == "info":
        return JSONResponse(_info_response())

    if method == "agent/run":
        run_input = body
        thread_id = run_input.get("threadId") or ""
        run_id = run_input.get("runId") or ""
        return _sse_response(_run_stream(thread_id, run_id, run_input))

    if method == "agent/connect":
        thread_id = body.get("threadId") or ""
        run_id = body.get("runId") or ""
        return _sse_response(_connect_stream(thread_id, run_id))

    if method == "agent/stop":
        # CopilotKit's stop button POSTs this with the threadId. Flag the active
        # run so its generator emits RUN_FINISHED(outcome=cancelled) at the next
        # event boundary (instead of silently no-op'ing and letting the model
        # keep streaming).
        run_body = envelope.get("body") or {}
        params = envelope.get("params") or {}
        stop_thread = (run_body.get("threadId") or params.get("threadId") or "").strip()
        if stop_thread:
            request_stop(stop_thread)
        return JSONResponse({"ok": True})

    if method == "agent/suggest":
        return _sse_response(_empty_sse())

    # inspector/transcribe/resource/request and others the frontend does not use.
    return JSONResponse({"error": "Not found", "method": method}, status_code=404)


async def _empty_sse() -> AsyncIterator[str]:
    """No suggestions — an empty (immediately-closed) SSE stream."""
    if False:  # pragma: no cover - makes this an empty async generator
        yield ""


# ── Tool approval decision (human-in-the-loop) ─────────────────────────────
@router.post("/agent/tool-approval")
async def tool_approval(request: Request):
    """The user approved/rejected a pending tool call (Approve/Reject card).

    Body: {threadId, toolCallId, approved}. Resolves the pending entry so the
    blocked tool resumes (or returns a rejection result to the model).
    """
    ident = resolve_identity(request)
    if ident is None:
        return JSONResponse({"error": "authentication_required",
                             "message": "登录已过期或未登录，请先登录"}, status_code=401)
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    body = _parse_envelope(await request.body())
    ok = approval.resolve(
        uid,
        str(body.get("threadId") or "").strip(),
        str(body.get("toolCallId") or "").strip(),
        bool(body.get("approved")),
    )
    return JSONResponse({"ok": ok})


# ── User-question answer (human-in-the-loop multiple choice) ───────────────
@router.post("/agent/tool-question")
async def tool_question(request: Request):
    """The user answered a pending multiple-choice question (question card).

    Body: {threadId, toolCallId, answer: {selected: [labels], custom?}}.
    Empty `selected` means the user skipped/dismissed — the blocked tool
    resumes with an "unanswered" result.
    """
    ident = resolve_identity(request)
    if ident is None:
        return JSONResponse({"error": "authentication_required",
                             "message": "登录已过期或未登录，请先登录"}, status_code=401)
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    body = _parse_envelope(await request.body())
    answer = body.get("answer")
    selected = answer.get("selected") if isinstance(answer, dict) else None
    if not isinstance(selected, list):
        selected = []
    selected = [str(x) for x in selected if str(x).strip()][:20]
    custom = answer.get("custom") if isinstance(answer, dict) else None
    custom = str(custom).strip()[:2000] if custom else None
    payload: dict = {"selected": selected}
    if custom:
        payload["custom"] = custom
    ok = approval.resolve(
        uid,
        str(body.get("threadId") or "").strip(),
        str(body.get("toolCallId") or "").strip(),
        payload,
    )
    return JSONResponse({"ok": ok})


# ── Skills (the composer's `/` menu) ──────────────────────────────────────
@router.get("/agent/skills")
async def skills_list(request: Request):
    """List the acting user's invocable skills: builtin (backend) + custom (workspace).

    The frontend refreshes it on mount and after each finished run (the agent
    may have created a new skill during the run).
    """
    ident = resolve_identity(request)
    if ident is None:
        return JSONResponse({"error": "authentication_required",
                             "message": "登录已过期或未登录，请先登录"}, status_code=401)
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    try:
        items = await asyncio.to_thread(skills.list_skills, uid)
    except Exception:  # noqa: BLE001 - fall back to builtins only
        items = list(skills.builtin_skills().values())
    return JSONResponse({"skills": [
        {"name": s.name, "description": s.description, "source": s.source}
        for s in items[:50]
    ]})
