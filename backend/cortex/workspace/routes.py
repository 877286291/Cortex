"""Workspace + admin HTTP routes (port of src/workspace/routes.ts).

    POST /workspace/:userId/files           multipart `file`  -> 201 {ok,user,path,bytes}
    POST /workspace/:userId/files/upload    multipart `files` (repeated) + ?path=destDir
                                             (folder uploads keep structure) -> 201 {ok,user,count,bytes,paths}
    DELETE /workspace/:userId/files?path=rel                -> {ok,user,path}     (auth)
    POST /workspace/:userId/files/move     {from,to}        -> {ok,user,from,to}   (auth)
    GET  /workspace/:userId/files                       -> {user,files:[{name,size}]}
    GET  /workspace/:userId/tree?depth=n                -> {user,tree:[...]}   (auth)
    GET  /workspace/:userId/suggestions                  -> {user,suggestions:[{id,kind,text}]} (auth)
    GET  /workspace/:userId/file?path=rel               -> FilePreview          (auth)
    GET  /workspace/:userId/file?path=rel&download=1    -> file bytes (attachment)
    GET  /workspace/:userId/file?path=rel&inline=1      -> file bytes (inline, for image/PDF preview;
                                                           Office files are LibreOffice-converted to PDF first)
    POST /workspace/:userId/exec      {command,timeoutMs}-> ExecRes              (auth)
    POST /admin/workspace/upgrade     {dryRun}           -> {ok,...,results}     (admin token)

The `:userId` is almost always the literal sentinel ``me`` (the frontend calls
``/workspace/me/*`` with the session cookie). All routes require a logged-in
session — login is mandatory, so an unauthenticated caller can't browse or run
commands in a workspace.
"""
from __future__ import annotations

import hmac
import json
import re
import shutil
import urllib.parse

import asyncio

from typing import List

from fastapi import APIRouter, File, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from ..acting import resolve_identity
from .. import config, stores
from ..office_preview import is_office_file, office_preview_pdf
from ..suggestions import build_suggestions
from ..workspace_sandbox import (WorkspaceError, exec_in_workspace, list_files, list_tree,
                                 read_workspace_file, upload_file, upload_files,
                                 upgrade_all_workspaces)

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


def _route_user_id(request: Request, user_id: str) -> str:
    """Upload/list scoping: login is mandatory, so always the acting user's own workspace."""
    return _require_auth_user(request)


def _require_auth_user(request: Request) -> str:
    ident = resolve_identity(request)
    if ident is None:
        raise _Err("authentication required", 401)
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
    uid = _route_user_id(request, user_id)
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
        uid = _route_user_id(request, user_id)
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


def _valid_name(name: str) -> str:
    n = (name or "").strip().strip("/")
    if not n or len(n) > 128 or not _NAME_RE.match(n) or n in (".", ".."):
        raise _Err("invalid name", 400)
    return n


@router.post("/workspace/{user_id}/files/create")
async def create_file(request: Request, user_id: str):
    """Create an (empty) file in the user's workspace: { path: "rel/path.txt" }."""
    try:
        uid = _require_auth_user(request)
        body = await _safe_json(request)
        rel = (body.get("path") or "").strip()
        if not rel or not _NAME_RE.match(rel.split("/")[-1]):
            raise _Err("invalid path", 400)
        target = _resolve_workspace_file(uid, rel)
        if target.exists():
            raise _Err("already exists", 409)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"")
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
        uid = _require_auth_user(request)
        body = await _safe_json(request)
        rel = (body.get("path") or "").strip()
        if not rel or not _NAME_RE.match(rel.split("/")[-1]):
            raise _Err("invalid path", 400)
        target = _resolve_workspace_file(uid, rel)
        target.mkdir(parents=True, exist_ok=True)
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
        uid = _require_auth_user(request)
        from ..workspace_sandbox import host_dir
        target = _resolve_workspace_file(uid, path)
        if target == host_dir(uid).resolve():
            raise _Err("cannot delete the workspace root", 400)
        if not target.exists():
            raise _Err("not found", 404)
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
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
        uid = _require_auth_user(request)
        from ..workspace_sandbox import host_dir
        body = await _safe_json(request)
        src = _resolve_workspace_file(uid, body.get("from", ""))
        dst = _resolve_workspace_file(uid, body.get("to", ""))
        root = host_dir(uid).resolve()
        if src == root:
            raise _Err("cannot move the workspace root", 400)
        if not src.exists():
            raise _Err("not found", 404)
        if dst.exists():
            raise _Err("target already exists", 409)
        if not dst.parent.exists():
            raise _Err("target parent not found", 400)
        if src.is_dir() and (dst == src or src in dst.parents):
            raise _Err("cannot move a directory into its own subtree", 400)
        shutil.move(str(src), str(dst))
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
    uid = _route_user_id(request, user_id)
    try:
        files = await list_files(uid)
        return _json({"user": uid, "files": files})
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "list failed"}, 400)


@router.get("/workspace/{user_id}/tree")
async def tree(request: Request, user_id: str, depth: int = Query(0)):
    try:
        uid = _require_auth_user(request)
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
        uid = _require_auth_user(request)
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
        uid = _require_auth_user(request)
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
    try:
        uid = _require_auth_user(request)
        body = await _safe_json(request)
        command = body.get("command", "")
        timeout_ms = body.get("timeoutMs")
        result = await exec_in_workspace(uid, command, timeout_ms or 20000)
        return _json(result)
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except WorkspaceError as e:
        return _json({"error": e.args[0] if e.args else "exec failed"}, 400)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.delete("/workspace/{user_id}/threads/{thread_id}")
async def delete_thread(request: Request, user_id: str, thread_id: str):
    """Delete one conversation thread (recorded turns) from the user's store."""
    try:
        uid = _require_auth_user(request)
        n = await asyncio.to_thread(stores.delete_thread, uid, thread_id)
        return _json({"ok": True, "deleted": n})
    except _Err as e:
        return _json({"error": e.args[0]}, e.status)
    except Exception as e:  # noqa: BLE001
        return _json({"error": str(e)}, 500)


@router.delete("/workspace/{user_id}/threads")
async def clear_threads(request: Request, user_id: str):
    """Delete all conversation threads for the user."""
    try:
        uid = _require_auth_user(request)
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
