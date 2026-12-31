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
from typing import AsyncIterator

from fastapi import APIRouter, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, StreamingResponse

from . import approval, background_runs, config, experience, identity, model_registry, projects, skills, stores, task_store
from .acting import resolve_identity
from .budget import Limits
from .agents.coordinator import frame, run as run_agent
from .thread_history import ThreadHistory  # noqa: F401 (re-exported for tests)
# The replay domain (HISTORY + frame builders) lives in agui_replay; re-exported
# here so existing imports from this module keep working.
from .agui_replay import (  # noqa: F401
    HISTORY, history_key,
    _assistant_turn_frames,
    _bucket_intact,
    _materialize_recorded,
    _record_frame,
    _run_history,
    _seed_history_from_store,
    _stored_frames,
    _user_turn_frames,
)

router = APIRouter()

# Methods the single-route endpoint accepts (mirrors @copilotkit/runtime single-route).
_VALID_METHODS = {
    "agent/run", "agent/suggest", "agent/connect", "agent/stop", "info",
    "inspector/metadata", "inspector/learning", "transcribe", "resource/request",
}
_AGENT_ID = "coordinatorAgent"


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


async def _run_stream(thread_id: str, run_id: str, run_input: dict) -> AsyncIterator[str]:
    """Stream one run live, recording every frame into the thread history for replay."""
    await _seed_history_from_store(thread_id)
    regenerate = bool(run_input.get("regenerate"))
    key = history_key(thread_id)
    prefix, suffix = _run_history(HISTORY.get(key), run_input)
    recorded: list[dict] = []
    async for chunk in run_agent(thread_id, run_id, run_input):
        raw = chunk[len("data: "):].strip()
        if raw:
            try:
                _record_frame(recorded, json.loads(raw))
            except json.JSONDecodeError:
                pass
        yield chunk
    if regenerate:
        last = recorded[-1] if recorded else {}
        if last.get("type") != "RUN_FINISHED" or (last.get("outcome") or {}).get("type") == "cancelled":
            return
    _materialize_recorded(recorded)
    HISTORY.replace(key, prefix + recorded + suffix)


async def _connect_stream(thread_id: str, _run_id: str) -> AsyncIterator[str]:
    """Replay a thread's stored history verbatim; unknown thread -> empty stream.

    The in-memory frame buffer is the primary source (it carries the full AG-UI
    frame sequence incl. tool calls). When it's empty — fresh process / container
    restart, or a thread that only predates this process — or when its head was
    truncated away (a very long run that overflowed the per-thread frame cap),
    fall back to the durable conversation records (user/assistant text turns) so
    the conversation still renders with its user question and thinking block.
    """
    events = HISTORY.get(history_key(thread_id))
    if events and _bucket_intact(events):
        for ev in events:
            yield frame(ev)
        return
    for ev in await _stored_frames(thread_id):
        yield frame(ev)


@router.post("/copilotkit")
async def copilotkit(request: Request):
    # The frontend proxies /copilotkit same-origin; resolve the acting user from the
    # session cookie so the agent's tools + conversation record scope to the right
    # workspace. Login is mandatory — unauthenticated requests are rejected with 401.
    ident = await resolve_identity(request)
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

    if method in ("agent/run", "agent/connect"):
        thread = body.get("threadId") or ""
        if not isinstance(thread, str):
            return JSONResponse({"message": "会话标识无效"}, status_code=400)
        try:
            scope = await asyncio.to_thread(projects.for_thread, uid, thread)
        except projects.MissingProject:
            return JSONResponse({"message": "项目会话不存在"}, status_code=404)
        identity.set_project(scope)

    if method == "info":
        return JSONResponse(_info_response())

    if method == "agent/run":
        run_input = body
        thread_id = run_input.get("threadId") or ""
        run_id = run_input.get("runId") or ""
        if run_input.get("budget") is not None:
            try:
                Limits.model_validate(run_input["budget"])
            except ValueError:
                return JSONResponse({"message": "请核对任务预算和输入、输出单价"}, status_code=422)
        if "learning" in run_input and not isinstance(run_input["learning"], bool):
            return JSONResponse({"message": "learning 必须是布尔值"}, status_code=422)
        model = run_input.get("model")
        if model is not None and (
            not isinstance(model, str) or not await asyncio.to_thread(model_registry.available, uid, model)
        ):
            # Reject before streaming — an SSE stream can't carry a clean HTTP
            # error. The frontend surfaces the message as a run error.
            return JSONResponse(
                {"error": "invalid_model", "message": f"未知模型：{model}"},
                status_code=400,
            )
        if "webSearch" in run_input and not isinstance(run_input["webSearch"], bool):
            return JSONResponse(
                {"error": "invalid_param", "message": "webSearch 必须是布尔值"},
                status_code=400,
            )
        enable_thinking = run_input.get("enableThinking")
        if enable_thinking is not None and not isinstance(enable_thinking, bool):
            return JSONResponse(
                {"error": "invalid_param", "message": "enableThinking 必须是布尔值"},
                status_code=400,
            )
        effort = run_input.get("thinkingEffort")
        if effort is not None and effort not in config.THINKING_EFFORT_CHOICES:
            return JSONResponse(
                {"error": "invalid_param", "message": f"未知的思考力度：{effort}"},
                status_code=400,
            )
        if not isinstance(thread_id, str) or not thread_id or not isinstance(run_id, str) or not run_id:
            return JSONResponse({"message": "缺少会话或运行标识"}, status_code=400)
        try:
            run = background_runs.start(uid, thread_id, run_id, run_input, _run_stream)
        except ValueError as err:
            return JSONResponse({"message": str(err)}, status_code=409)
        return _sse_response(run.stream())

    if method == "agent/connect":
        thread_id = body.get("threadId") or ""
        run_id = body.get("runId") or ""
        live = background_runs.active.get((uid, thread_id))
        return _sse_response(live.stream(replay=True) if live else _connect_stream(thread_id, run_id))

    if method == "agent/stop":
        stop_thread = (body.get("threadId") or (envelope.get("params") or {}).get("threadId") or "").strip()
        live = background_runs.active.get((uid, stop_thread))
        if live and (not body.get("runId") or body["runId"] == live.run_id):
            live.stop()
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
    ident = await resolve_identity(request)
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
    ident = await resolve_identity(request)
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


# ── Skills (the composer's `/` menu + Explore page) ───────────────────────
def _unauthorized() -> JSONResponse:
    return JSONResponse({"error": "authentication_required",
                         "message": "登录已过期或未登录，请先登录"}, status_code=401)


def _skill_item(s: skills.Skill, uid: str, shared: dict[str, skills.Skill]) -> dict:
    """Wire format for one skill. Shared entries carry the publisher info;
    custom entries carry whether a same-named published copy already exists
    (so the UI can offer "更新已发布" / block names owned by someone else).
    """
    item = {"name": s.name, "description": s.description, "source": s.source}
    if s.category:
        item["category"] = s.category
    if s.source == "shared":
        item["publisher"] = s.publisher
        item["published_at"] = s.published_at
        item["mine"] = bool(s.owner_uid) and s.owner_uid == uid
    elif s.source == "custom":
        sh = shared.get(s.name)
        if sh is not None and sh.owner_uid:
            item["has_published" if sh.owner_uid == uid else "published_by_other"] = True
    elif s.source == "installed":
        # the install is a snapshot — flag when the owner re-published since
        if s.name in shared and skills.has_skill_update(uid, s.name):
            item["update_available"] = True
    return item


@router.api_route("/agent/experience", methods=["GET", "DELETE"])
async def task_experience(request: Request, threadId: str = ""):
    ident = await resolve_identity(request)
    if not ident:
        return _unauthorized()
    uid = ident[0]
    try:
        project = await asyncio.to_thread(projects.for_thread, uid, threadId)
    except projects.MissingProject:
        return JSONResponse({"message": "项目会话不存在"}, status_code=404)
    workspace = project["id"] if project else uid
    if request.method == "DELETE":
        await asyncio.to_thread(experience.clear, uid, workspace)
    rows = await asyncio.to_thread(experience.listing, uid, workspace)
    return JSONResponse({"items": rows}, headers={"Cache-Control": "private, no-store"})


@router.get("/agent/tasks")
async def tasks_list(request: Request):
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid = ident[0]
    unread = request is not None and request.query_params.get("unread") == "1"
    tasks = await asyncio.to_thread(task_store.history, uid, unread)
    if not unread:
        tasks = [run.summary() for run in background_runs.active.values() if run.uid == uid] + tasks
    return JSONResponse({"tasks": tasks}, headers={"Cache-Control": "no-store"})


@router.post("/agent/tasks/control")
async def control_task(request: Request):
    ident = await resolve_identity(request)
    if not ident:
        return _unauthorized()
    body = _parse_envelope(await request.body())
    thread, run, action = (body.get(k) for k in ("threadId", "runId", "action"))
    if not all(isinstance(v, str) and v for v in (thread, run, action)):
        return JSONResponse({"message": "任务参数无效"}, status_code=400)
    uid = ident[0]
    if action == "retry":
        prompt = await asyncio.to_thread(task_store.retry_prompt, uid, thread, run)
        if prompt:
            return JSONResponse({"prompt": prompt}, headers={"Cache-Control": "private, no-store"})
        return JSONResponse({"message": "没有可恢复的任务指令"}, status_code=404)
    live = background_runs.active.get((uid, thread))
    if not live or live.run_id != run:
        return JSONResponse({"message": "任务已结束或不存在"}, status_code=404)
    try:
        live.control(action)
    except ValueError as exc:
        return JSONResponse({"message": str(exc)}, status_code=409)
    if action == "stop" and live.worker:
        await asyncio.shield(live.worker)
    return live.summary()


@router.post("/agent/tasks/read")
async def mark_task_read(request: Request):
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    body = _parse_envelope(await request.body())
    await asyncio.to_thread(task_store.acknowledge, ident[0], body.get("threadId"), body.get("runId"))
    return {"ok": True}


@router.get("/agent/models")
async def models_list(request: Request):
    """The first model is the deployment default."""
    ident = await resolve_identity(request)
    if not ident:
        return _unauthorized()
    return await asyncio.to_thread(model_registry.listing, ident[0])


@router.get("/agent/skills")
async def skills_list(request: Request):
    """List the acting user's invocable skills: builtin + custom + shared (library).

    The frontend refreshes it on mount and after each finished run (the agent
    may have created a new skill during the run).
    """
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    try:
        items = await asyncio.to_thread(skills.list_skills, uid)
        shared = await asyncio.to_thread(skills.shared_skills)
    except Exception:  # noqa: BLE001 - fall back to builtins only
        items, shared = list(skills.builtin_skills().values()), {}
    catalog = await asyncio.to_thread(lambda: [_skill_item(s, uid, shared) for s in items])
    return JSONResponse({"skills": catalog}, headers={"Cache-Control": "private, no-store"})


async def _skill_mutation(fn, uid: str, name: str, *args):
    """Run a skills-library mutation off the event loop; map errors to status codes."""
    try:
        await asyncio.to_thread(fn, uid, name, *args)
    except FileNotFoundError as e:
        return JSONResponse({"error": "not_found", "message": str(e)}, status_code=404)
    except PermissionError as e:
        return JSONResponse({"error": "forbidden", "message": str(e)}, status_code=403)
    except (ValueError, OSError) as e:
        return JSONResponse({"error": "invalid", "message": str(e) or "操作失败"}, status_code=400)
    return JSONResponse({"ok": True})


@router.post("/agent/skills/{name}/publish")
async def skill_publish(name: str, request: Request):
    """Publish the user's workspace skill into the shared library (all users)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.publish_skill, uid, name, uname)


@router.delete("/agent/skills/{name}/publish")
async def skill_unpublish(name: str, request: Request):
    """Unpublish a shared skill (publisher only)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.unpublish_skill, uid, name)


@router.post("/agent/skills/{name}/install")
async def skill_install(name: str, request: Request):
    """Install a shared skill for the user (hidden install dir; then invocable)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.install_skill, uid, name)


@router.delete("/agent/skills/{name}/install")
async def skill_uninstall(name: str, request: Request):
    """Remove the user's installed copy of a skill (hidden install dir)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.uninstall_skill, uid, name)


@router.post("/agent/skills/{name}/restore")
async def skill_restore(name: str, request: Request):
    """Copy the published version of a shared skill back into the publisher's
    workspace (取回工作区) so it can be edited and re-published."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.restore_skill, uid, name)


@router.post("/agent/skills/{name}/update")
async def skill_update(name: str, request: Request):
    """Re-copy the current published version over the user's installed copy."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.update_skill, uid, name)


@router.delete("/agent/skills/{name}")
async def skill_delete(name: str, request: Request):
    """Delete the user's own copy of a skill (hidden skill store)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    return await _skill_mutation(skills.delete_skill, uid, name)


@router.get("/agent/skills/{name}")
async def skill_get(name: str, request: Request):
    """Full editable content of the user's own skill (Explore 编辑)."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    try:
        data = await asyncio.to_thread(skills.get_my_skill_content, uid, name)
    except FileNotFoundError as e:
        return JSONResponse({"error": "not_found", "message": str(e)}, status_code=404)
    except (ValueError, OSError) as e:
        return JSONResponse({"error": "invalid", "message": str(e) or "读取失败"}, status_code=400)
    return JSONResponse({"ok": True, **data})


@router.put("/agent/skills/{name}")
async def skill_edit(name: str, request: Request):
    """Edit the user's own skill: rename (body `name`) + description/category/body."""
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    try:
        payload = await request.json()
    except (ValueError, UnicodeDecodeError):
        return JSONResponse({"error": "invalid", "message": "请求体必须是 JSON"}, status_code=400)
    if not isinstance(payload, dict):
        return JSONResponse({"error": "invalid", "message": "请求体必须是 JSON 对象"}, status_code=400)
    return await _skill_mutation(
        skills.create_my_skill if payload.get("create") is True else skills.edit_my_skill,
        uid,
        name,
        *([] if payload.get("create") is True else [payload.get("name") or name]),
        str(payload.get("description", "")),
        payload.get("category") if isinstance(payload.get("category"), str) else None,
        str(payload.get("body", "")),
    )


@router.post("/agent/skills")
async def skill_upload(
    request: Request,
    name: str = Form(...),
    files: list[UploadFile] = File(...),
):
    """Import a skill folder into the user's hidden skill store (Explore 上传技能).

    Multipart form: ``name`` field + repeated ``files`` parts whose filenames may
    carry a relative path (folder uploads preserve the structure).
    """
    ident = await resolve_identity(request)
    if ident is None:
        return _unauthorized()
    uid, uname, authed = ident
    identity.set_identity(uid, uname, authed)
    entries: list[tuple[str, bytes]] = []
    for f in files:
        data = await f.read()
        entries.append((f.filename or "upload", data))
    try:
        s = await asyncio.to_thread(skills.upload_my_skill, uid, name, entries)
    except (ValueError, OSError) as e:
        return JSONResponse({"error": "invalid", "message": str(e) or "上传失败"}, status_code=400)
    return JSONResponse({"ok": True, "name": s.name, "description": s.description})


@router.get("/agent/skills/{name}/versions")
async def skill_versions(name: str, request: Request, source: str = "custom"):
    ident = await resolve_identity(request)
    if not ident:
        return _unauthorized()
    try:
        rows = await asyncio.to_thread(skills.history, ident[0], name, source)
        return JSONResponse({"versions": rows}, headers={"Cache-Control": "private, no-store"})
    except (ValueError, OSError) as exc:
        return JSONResponse({"message": str(exc)}, status_code=404)


@router.post("/agent/skills/{name}/versions/{version}")
async def skill_rollback(name: str, version: str, request: Request, expected: str, source: str = "custom"):
    ident = await resolve_identity(request)
    if not ident:
        return _unauthorized()
    return await _skill_mutation(skills.rollback, ident[0], name, source, version, expected)
