"""Workspace + admin HTTP routes (port of src/workspace/routes.ts).

    POST /workspace/:userId/files           multipart `file`  -> 201 {ok,user,path,bytes}
    POST /workspace/:userId/files/upload    multipart `files` (repeated) + ?path=destDir
                                             (folder uploads keep structure) -> 201 {ok,user,count,bytes,paths}
    DELETE /workspace/:userId/files?path=rel                -> {ok,user,path}     (auth)
    POST /workspace/:userId/files/move     {from,to}        -> {ok,user,from,to}   (auth)
    GET  /workspace/:userId/files                       -> {user,files:[{name,size}]}
    GET  /workspace/:userId/tree?depth=n                -> {user,tree:[...]}   (auth)
    GET  /workspace/me/threads                          -> {user,threads:[...]} (auth)
    GET  /workspace/:userId/suggestions                  -> {user,suggestions:[{id,kind,text}]} (auth)
    GET  /workspace/:userId/file?path=rel               -> FilePreview          (auth)
    GET  /workspace/:userId/file?path=rel&download=1    -> file bytes (attachment)
    GET  /workspace/:userId/file?path=rel&inline=1      -> file bytes (inline, for image/PDF preview;
                                                           Office files are LibreOffice-converted to PDF first)
    POST /workspace/:userId/exec      {command,timeoutMs}-> SSE stream:
                                       event: chunk {kind:"out"|"err",text} … +
                                       event: result ExecRes | event: error (auth)
    POST /admin/workspace/upgrade     {dryRun}           -> {ok,...,results}     (admin token)

The `:userId` is almost always the literal sentinel ``me`` (the frontend calls
``/workspace/me/*`` with the session cookie). All routes require a logged-in
session — login is mandatory, so an unauthenticated caller can't browse or run
commands in a workspace.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import re
import shutil
from typing import List

from fastapi import APIRouter, File, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from ..acting import resolve_identity
from .. import background_runs, config, projects, stores
from ..office_preview import is_office_file, office_preview_pdf
from ..suggestions import build_suggestions
from .thread_index import recent_threads
from ..workspace_sandbox import (WorkspaceError, close_session, exec_in_workspace,
                                 list_files, list_tree, read_workspace_file, upload_file,
                                 upload_files, upgrade_all_workspaces)

router = APIRouter()


class _Err(Exception):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


def _json(obj, status: int = 200) -> JSONResponse:
    return JSONResponse(obj, status_code=status)


async def _safe_json(request: Request) -> dict:
    try:
        raw = await request.body()
        return json.loads(raw) if raw else {}
    except Exception:
        return {}


async def _route_user_id(request: Request, user_id: str) -> str:
    """Upload/list scoping: login is mandatory, so always the acting user's own workspace."""
    return await _require_auth_user(request)


async def _require_auth_user(request: Request) -> str:
    ident = await resolve_identity(request)
    if ident is None:
        raise _Err("authentication required", 401)
    scope = request.path_params.get("user_id", "me")
    if scope.startswith("proj-"):
        try:
            await asyncio.to_thread(projects.get, ident[0], scope)
        except projects.MissingProject as exc:
            raise _Err("项目不存在", 404) from exc
        return scope
    return ident[0]


def _require_admin(request: Request) -> None:
    expected = config.ADMIN_TOKEN
    if not expected:
        raise _Err("admin token not configured (set CORTEX_ADMIN_TOKEN)", 503)
    got = request.headers.get("x-admin-token", "")
    a, b = got.encode(), expected.encode()
    if len(a) != len(b) or not hmac.compare_digest(a, b):
        raise _Err("invalid admin token", 401)


def _resolve_workspace_file(uid: str, rel: str):
    """Resolve a workspace-relative path for direct host-dir file ops (create/download)."""
    from ..workspace_sandbox import host_dir
    root = host_dir(uid)
    clean = (rel or "").strip().lstrip("/")
    if not clean:
        raise _Err("invalid path", 400)
    target = (root / clean).resolve()
    root_res = root.resolve()
    if target != root_res and root_res not in target.parents:
        raise _Err("path escapes the workspace", 400)
    return target


@router.post("/workspace/{user_id}/files")
async def upload(request: Request, user_id: str, file: UploadFile = File(...)):
    try:
        uid = await _route_user_id(request, user_id)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    data = await file.read()
    name = file.filename or "upload.bin"
    try:
        out = await upload_file(uid, name, data)
        return _json({"ok": True, "user": uid, "path": out["path"], "bytes": len(data)}, 201)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "upload failed"}, 400)


@router.post("/workspace/{user_id}/files/upload")
async def upload_batch(
    request: Request,
    user_id: str,
    # typing.List (not the builtin) — the module defines a route function
    # named `list`, which would shadow the builtin when FastAPI evals the
    # stringified annotation (`from __future__ import annotations`).
    files: List[UploadFile] = File(...),
    path: str = Query(""),
):
    """Upload one or more files into a workspace directory.

    Multipart form with repeated ``files`` fields. Each part's filename may
    carry a relative path (folder uploads preserve the directory structure).
    ``?path=rel/dir`` picks the destination directory (default: root).
    """
    try:
        uid = await _route_user_id(request, user_id)
        entries: list[tuple[str, bytes]] = []
        for f in files:
            data = await f.read()
            entries.append((f.filename or "upload", data))
        out = await upload_files(uid, entries, path)
        return _json(
            {"ok": True, "user": uid, "count": len(out["paths"]),
             "bytes": out["bytes"], "paths": out["paths"]},
            201,
        )
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "upload failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


# ── Workspace file/folder creation (the frontend "new file / new folder" buttons) ──
_NAME_RE = re.compile(r"^[^/\\:\0]{1,128}$")


@router.post("/workspace/{user_id}/files/create")
async def create_file(request: Request, user_id: str):
    """Create an (empty) file in the user's workspace: { path: "rel/path.txt" }."""
    try:
        uid = await _require_auth_user(request)
        body = await _safe_json(request)
        rel = (body.get("path") or "").strip()
        if not rel or not _NAME_RE.match(rel.split("/")[-1]):
            raise _Err("invalid path", 400)
        target = _resolve_workspace_file(uid, rel)

        def _create() -> None:
            if target.exists():
                raise _Err("already exists", 409)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"")

        await asyncio.to_thread(_create)
        return _json({"ok": True, "user": uid, "path": rel}, 201)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "create failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.post("/workspace/{user_id}/files/dir")
async def create_dir(request: Request, user_id: str):
    """Create a directory in the user's workspace: { path: "rel/newdir" }."""
    try:
        uid = await _require_auth_user(request)
        body = await _safe_json(request)
        rel = (body.get("path") or "").strip()
        if not rel or not _NAME_RE.match(rel.split("/")[-1]):
            raise _Err("invalid path", 400)
        target = _resolve_workspace_file(uid, rel)
        await asyncio.to_thread(target.mkdir, parents=True, exist_ok=True)
        return _json({"ok": True, "user": uid, "path": rel}, 201)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "mkdir failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.delete("/workspace/{user_id}/files")
async def delete_file(request: Request, user_id: str, path: str = Query("")):
    """Delete a file or directory (recursively): ?path=rel/path."""
    try:
        uid = await _require_auth_user(request)
        from ..workspace_sandbox import host_dir
        target = _resolve_workspace_file(uid, path)
        if target == host_dir(uid).resolve():
            raise _Err("cannot delete the workspace root", 400)
        def _delete() -> None:
            if not target.exists():
                raise _Err("not found", 404)
            if target.is_dir():
                shutil.rmtree(target)  # can take seconds on a big tree
            else:
                target.unlink()

        await asyncio.to_thread(_delete)
        return _json({"ok": True, "user": uid, "path": (path or "").strip().lstrip("/")}, 200)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "delete failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.post("/workspace/{user_id}/files/move")
async def move_file(request: Request, user_id: str):
    """Move a file or directory inside the workspace: { from, to } (both relative)."""
    try:
        uid = await _require_auth_user(request)
        from ..workspace_sandbox import host_dir
        body = await _safe_json(request)
        src = _resolve_workspace_file(uid, body.get("from", ""))
        dst = _resolve_workspace_file(uid, body.get("to", ""))
        root = host_dir(uid).resolve()
        if src == root:
            raise _Err("cannot move the workspace root", 400)
        def _move() -> None:
            if not src.exists():
                raise _Err("not found", 404)
            if dst.exists():
                raise _Err("target already exists", 409)
            if not dst.parent.exists():
                raise _Err("target parent not found", 400)
            if src.is_dir() and (dst == src or src in dst.parents):
                raise _Err("cannot move a directory into its own subtree", 400)
            shutil.move(str(src), str(dst))  # can take seconds on a big tree

        await asyncio.to_thread(_move)
        return _json(
            {
                "ok": True,
                "user": uid,
                "from": (body.get("from") or "").strip().lstrip("/"),
                "to": (body.get("to") or "").strip().lstrip("/"),
            },
            200,
        )
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "move failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.get("/workspace/{user_id}/files")
async def list(request: Request, user_id: str):
    try:
        uid = await _route_user_id(request, user_id)
        files = await list_files(uid)
        return _json({"user": uid, "files": files})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "list failed"}, 400)


@router.get("/workspace/{user_id}/tree")
async def tree(request: Request, user_id: str, depth: int = Query(0)):
    try:
        uid = await _require_auth_user(request)
        out = await list_tree(uid, depth if depth else None)
        return _json({"user": uid, "tree": out["tree"]})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "tree failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.get("/workspace/{user_id}/suggestions")
async def suggestions(request: Request, user_id: str):
    """Personalized new-chat starter prompts (recent topics + workspace + habit)."""
    try:
        uid = await _require_auth_user(request)
        items = await asyncio.to_thread(build_suggestions, uid)
        return _json({"user": uid, "suggestions": items})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


# Preview PDFs (real .pdf files and LibreOffice conversions) are declared
# application/octet-stream, not application/pdf. The on-page preview parses
# the bytes itself (pdf.js — content-type agnostic), while several browsers
# (CN Chromium forks' PDF-download helpers) hijack responses labeled
# application/pdf at the network layer: they hand the body to their download
# manager and leave the page's fetch() with an empty body, which read as
# "the preview is empty + a download popup". octet-stream is not hijacked.
# The explicit download button (download=1) keeps the real content type.
_PREVIEW_PDF_MEDIA = "application/octet-stream"


# HEAD is declared explicitly: the Office preview warms its LibreOffice
# conversion with a HEAD request, and starlette >= 1.0 no longer adds HEAD
# to GET routes automatically (it used to — 405 broke the preview).
@router.api_route("/workspace/{user_id}/file", methods=["GET", "HEAD"])
async def file(request: Request, user_id: str, path: str = Query(""), download: int = Query(0), inline: int = Query(0), raw: int = Query(0)):
    try:
        uid = await _require_auth_user(request)
        if download or inline:
            target = _resolve_workspace_file(uid, path)
            if not target.is_file():
                raise _Err("not found", 404)
            # raw=1 serves the original file as-is — the client-side sheet
            # preview (xlsx/xls/csv) parses it in the browser, no conversion.
            if not download and not raw and is_office_file(target.name):
                # Office files have no native browser renderer: preview a
                # LibreOffice-converted PDF (cached) instead of the original.
                # Served as octet-stream without a filename — see
                # _PREVIEW_PDF_MEDIA above.
                pdf = await office_preview_pdf(uid, path)
                return FileResponse(pdf, media_type=_PREVIEW_PDF_MEDIA)
            if not download and not raw and target.suffix.lower() == ".pdf":
                # Real PDFs render via pdf.js in the page — same octet-stream
                # treatment as the converted PDFs above.
                return FileResponse(target, media_type=_PREVIEW_PDF_MEDIA)
            # Everything else: raw inline (sheet/docx bytes for the
            # in-browser parsers) keeps its natural content type;
            # download=1 is an explicit attachment with the original name.
            return FileResponse(
                target,
                filename=target.name,
                content_disposition_type="inline" if inline else "attachment",
            )
        out = await read_workspace_file(uid, path)
        return _json(out)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "read failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.post("/workspace/{user_id}/exec")
async def exec_route(request: Request, user_id: str):
    """Run a command, streaming its output live as SSE.

    Frames: `event: chunk` ({"kind": "out"|"err", "text": ...}) as output
    arrives, then a final `event: result` with the same shape the old
    one-shot JSON response had (truncated stdout/stderr, exitCode, …) or
    `event: error` with {"message"}. A `: keepalive` comment frame goes out
    every 15s so proxies don't drop idle connections during long commands.
    """
    try:
        uid = await _require_auth_user(request)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    body = await _safe_json(request)
    command = body.get("command", "")
    timeout_ms = body.get("timeoutMs")

    def frame(event: str, payload: dict) -> bytes:
        return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")

    async def stream():
        queue: asyncio.Queue[bytes] = asyncio.Queue()

        def on_chunk(kind: str, text: str) -> None:
            queue.put_nowait(frame("chunk", {"kind": kind, "text": text}))

        try:
            task = asyncio.create_task(
                exec_in_workspace(uid, command, timeout_ms or 20000, on_chunk=on_chunk))

            def _on_exec_done(_t: asyncio.Task) -> None:
                # Cleanup lives in a done-callback (event-loop context), not in
                # this generator's finally: the response task can be cancelled
                # a second time while unwinding, which silently interrupted an
                # `await close_session()` before and left the session with an
                # undrained pipe that desynced the next command. If the exec
                # was aborted, kill the session so its in-flight command can't
                # bleed into the next one; the in-container `timeout` wrapper
                # bounds any orphaned work.
                if _t.cancelled():
                    asyncio.ensure_future(close_session(uid))

            task.add_done_callback(_on_exec_done)
            try:
                # Wait for the next output frame OR task completion, whichever
                # comes first. (Waiting on the queue alone would stall up to
                # the keepalive timeout after the final chunk, delaying the
                # result frame — the generator would be stuck in queue.get()
                # and only notice task.done() after the 15s timeout.)
                while True:
                    get_fut = asyncio.ensure_future(queue.get())
                    done: set[asyncio.Future] = set()
                    try:
                        done, _ = await asyncio.wait(
                            {get_fut, task}, timeout=15,
                            return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        if not get_fut.done():
                            get_fut.cancel()
                    if get_fut.done() and not get_fut.cancelled():
                        yield get_fut.result()
                        continue
                    if task.done():
                        break
                    yield b": keepalive\n\n"
                # Drain frames enqueued between the last wait and the break.
                while not queue.empty():
                    yield queue.get_nowait()
                try:
                    yield frame("result", task.result())
                except WorkspaceError as e:
                    yield frame("error", {"message": e.args[0] if e.args else "exec failed"})
                except BaseException:
                    # Task was cancelled/failed in a way we didn't anticipate
                    # (e.g. server shutdown) — close the stream with an error
                    # instead of dying mid-response.
                    yield frame("error", {"message": "命令被中断，请重试"})
            finally:
                # Client went away mid-stream: cancel the exec so it doesn't
                # hold the session lock for the full command timeout. Actual
                # session cleanup happens in _on_exec_done — a done-callback
                # runs in the event-loop context, immune to a second
                # cancellation of this response task.
                if not task.done():
                    task.cancel()
        except Exception as e:  # noqa: BLE001
            yield frame("error", {"message": str(e)})

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/workspace/me/threads")
async def personal_threads(request: Request):
    try:
        uid = await _require_auth_user(request)
        threads = await asyncio.to_thread(recent_threads, uid)
        return JSONResponse({"user": uid, "threads": threads}, headers={"Cache-Control": "private, no-store"})
    except _Err as exc:
        return _json({"error": exc.args[0]}, exc.status)
    except OSError:
        return _json({"error": "暂时无法读取会话列表"}, 503)


@router.delete("/workspace/{user_id}/threads/{thread_id}")
async def delete_thread(request: Request, user_id: str, thread_id: str):
    """Delete one conversation thread (recorded turns) from the user's store."""
    try:
        uid = await _require_auth_user(request)
        if user_id != "me":
            raise _Err("请通过个人会话入口管理记录", 400)
        try:
            scope = await asyncio.to_thread(projects.for_thread, uid, thread_id)
        except projects.MissingProject as exc:
            raise _Err("会话不存在", 404) from exc
        await background_runs.forget(uid, thread_id)
        n = await asyncio.to_thread(stores.delete_thread, scope["id"] if scope else uid, thread_id)
        if scope:
            await asyncio.to_thread(projects.forget, uid, thread_id)
        return _json({"ok": True, "deleted": n})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.delete("/workspace/{user_id}/threads")
async def clear_threads(request: Request, user_id: str):
    """Delete all conversation threads for the user."""
    try:
        uid = await _require_auth_user(request)
        if user_id != "me":
            raise _Err("请通过个人会话入口管理记录", 400)
        await background_runs.forget(uid)
        n = await asyncio.to_thread(stores.clear_threads, uid)
        return _json({"ok": True, "deleted": n})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.post("/admin/workspace/upgrade")
async def admin_upgrade(request: Request):
    try:
        _require_admin(request)
        body = await _safe_json(request)
        dry_run = body.get("dryRun") is True
        results = await upgrade_all_workspaces(dry_run=dry_run)
        return _json({"ok": True, "currentVersion": config.WS_IMAGE_VERSION,
                      "dryRun": dry_run, "results": results})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)
