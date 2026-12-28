"""Authenticated artifact library. Version IDs never authorize access on their own."""
import asyncio
import sqlite3
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import artifacts, projects, workspace_sandbox
from .acting import resolve_identity
from .office_preview import archived_office_preview_pdf

router = APIRouter(prefix="/agent/artifacts")

_INLINE_MEDIA = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif", ".ico": "image/x-icon",
    # Match the workspace PDF preview. PDF.js reads the bytes directly.
    ".pdf": "application/octet-stream",
}


async def owner(request: Request):
    user = await resolve_identity(request)
    if not user:
        raise HTTPException(401, "请先登录")
    key = request.query_params.get("project")
    if key:
        try:
            await asyncio.to_thread(projects.get, user[0], key)
        except projects.MissingProject as exc:
            raise HTTPException(404, "项目不存在") from exc
        return key
    return user[0]


async def call(fn, *args):
    try:
        return await asyncio.to_thread(fn, *args)
    except artifacts.ArchiveError as exc:
        raise HTTPException(exc.status, str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(404, "工作区文件不存在") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(400, "无法访问该文件，请检查路径、权限或符号链接") from exc
    except sqlite3.Error as exc:
        raise HTTPException(503, "成果库暂时不可用") from exc


class Capture(BaseModel):
    path: str


class Restore(BaseModel):
    latestId: int


@router.get("")
async def library(response: Response, thread: str = "", run: str = "", uid: str = Depends(owner)):
    response.headers["Cache-Control"] = "private, no-store"
    return {"versions": await call(artifacts.listing, uid, thread, run)}


@router.post("")
async def capture(body: Capture, uid: str = Depends(owner)):
    return {"version": await call(artifacts.capture, uid, body.path)}


@router.head("/{key}", include_in_schema=False)
@router.get("/{key}")
async def download(key: int, inline: int = 0, uid: str = Depends(owner)):
    name, data = await call(artifacts.download, uid, key)
    media = _INLINE_MEDIA.get(Path(name).suffix.lower()) if inline == 1 else None
    disposition = "inline" if media else "attachment"
    return Response(data, media_type=media or "application/octet-stream", headers={
        "Content-Disposition": disposition + "; filename*=UTF-8''" + quote(name, safe=""),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    })


@router.post("/{key}/restore")
async def restore(key: int, body: Restore, uid: str = Depends(owner)):
    extra = await call(artifacts.restore_growth, uid, key)
    if extra:
        try:
            await workspace_sandbox._enforce_storage_limit(uid, extra)
        except workspace_sandbox.WorkspaceError as exc:
            raise HTTPException(413, str(exc)) from exc
    return {"version": await call(artifacts.restore, uid, key, body.latestId)}


@router.delete("/{key}")
async def remove(key: int, uid: str = Depends(owner)):
    await call(artifacts.remove, uid, key)
    return {"ok": True}


@router.get("/{key}/changes")
async def changes(key: int, response: Response, uid: str = Depends(owner)):
    response.headers["Cache-Control"] = "private, no-store"
    return {"lines": await call(artifacts.compare, uid, key)}


@router.get("/preview/{version}")
async def preview(version: int, path: str, response: Response, artifactId: int | None = None,
                  uid: str = Depends(owner)):
    response.headers["Cache-Control"] = "private, no-store"
    return await call(artifacts.preview, uid, path, version, artifactId)


@router.api_route("/{key}/pdf", methods=["GET", "HEAD"])
async def office_preview(key: int, uid: str = Depends(owner)):
    name, data = await call(artifacts.download, uid, key)
    try:
        pdf = await archived_office_preview_pdf(uid, name, data)
    except workspace_sandbox.WorkspaceError as exc:
        raise HTTPException(400, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(503, "文档转换服务暂时不可用") from exc
    return FileResponse(pdf, media_type="application/octet-stream", headers={"Cache-Control": "private, no-store"})
