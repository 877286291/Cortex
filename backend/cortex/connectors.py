"""Private, workspace-bound connections. Only the worker can unwrap credentials."""
import asyncio
import json
import os
import re
from typing import Literal
from uuid import uuid4

from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr, ValidationError

from . import github_issues, online_table, projects, task_store
from .acting import resolve_identity
from .source_errors import SourceError

router = APIRouter(prefix="/agent/connectors")
REVOKED = "数据源已撤销或不属于此工作空间，请编辑计划重新绑定"


class GitHubInput(BaseModel, extra="forbid", str_strip_whitespace=True):
    repository: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}$")
    projectId: str | None = None
    token: SecretStr | None = None


class TableInput(BaseModel, extra="forbid", str_strip_whitespace=True):
    name: str = Field(min_length=1, max_length=80)
    kind: Literal["csv", "json"]
    url: str = Field(min_length=1, max_length=2048)
    path: str = Field(default="", max_length=200)
    projectId: str | None = None
    token: SecretStr | None = None


def cipher():
    try:
        return Fernet(os.environ.get("CORTEX_CONNECTOR_KEY", "").encode())
    except ValueError:
        raise SourceError("服务尚未配置有效的 CORTEX_CONNECTOR_KEY，暂时只能连接公开数据源") from None


async def owner(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    ident = await resolve_identity(request)
    if not ident:
        raise HTTPException(401, "请先登录")
    return ident[0]


def require(db, uid, key, project):
    if not db.execute("SELECT 1 FROM connectors WHERE id=? AND uid=? AND project IS ?",
                      (key, uid, project)).fetchone():
        raise HTTPException(409, REVOKED)


def lookup(uid, key, project):
    with task_store.connection() as db:
        row = db.execute("SELECT repo,secret,dataset FROM connectors WHERE id=? AND uid=? AND project IS ?",
                         (key, uid, project)).fetchone()
    if not row:
        raise SourceError(REVOKED)
    return row


async def read(uid, key, project):
    name, secret, dataset = await asyncio.to_thread(lookup, uid, key, project)
    try:
        token = cipher().decrypt(secret).decode() if secret else None
    except InvalidToken:
        raise SourceError("无法解密凭据，请重新连接数据源") from None

    async def check():
        await asyncio.to_thread(lookup, uid, key, project)

    if dataset:
        return await online_table.read(name, json.loads(dataset), token, check)
    return await github_issues.read(name, token, check)


@router.get("")
def listing(uid=Depends(owner)):
    with task_store.connection() as db:
        rows = db.execute("""SELECT c.id,c.repo,c.project,c.secret IS NOT NULL, json_extract(c.dataset,'$.kind'),
            (SELECT count(*) FROM schedules s WHERE s.uid=c.uid AND json_extract(s.spec,'$.connectorId')=c.id)
            FROM connectors c WHERE c.uid=? ORDER BY c.rowid DESC""", (uid,))
        return [dict(id=k, name=name, kind=kind or "github", repository=None if kind else name,
                     projectId=p, authenticated=bool(a), plans=n)
                for k, name, p, a, kind, n in rows]


@router.post("/github")
async def create(request: Request, uid=Depends(owner)):
    # Never echo submitted tokens in validation errors.
    try:
        spec = GitHubInput.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(422, "请使用 owner/repository 格式填写仓库") from None
    if spec.repository.split("/")[1] in (".", ".."):
        raise HTTPException(422, "仓库名称无效")
    token = spec.token.get_secret_value().strip() if spec.token else ""
    if token and not re.fullmatch(r"[A-Za-z0-9_]{10,512}", token):
        raise HTTPException(422, "请检查令牌格式")
    return await persist(uid, spec.repository, spec.projectId, token)


@router.post("/table")
async def create_table(request: Request, uid=Depends(owner)):
    try:
        spec = TableInput.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(422, "请检查名称、文件格式和数据源地址") from None
    if spec.kind == "csv" and spec.path:
        raise HTTPException(422, "CSV 不需要数组路径")
    token = spec.token.get_secret_value().strip() if spec.token else ""
    if len(token) > 4096 or (token and not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token)):
        raise HTTPException(422, "请检查 Bearer 令牌格式")
    settings = spec.model_dump(include={"kind", "url", "path"})
    return await persist(uid, spec.name, spec.projectId, token, settings)


async def persist(uid, name, project, token, settings=None):
    if project is not None:
        try:
            await asyncio.to_thread(projects.get, uid, project)
        except projects.MissingProject:
            raise HTTPException(404, "项目不存在") from None
    try:
        secret = cipher().encrypt(token.encode()) if token else None
        snapshot = (await online_table.read(name, settings, token) if settings
                    else await github_issues.read(name, token))
    except SourceError as exc:
        raise HTTPException(400, str(exc)) from None
    key = uuid4().hex

    def save():
        with task_store.connection() as db:
            db.execute("INSERT INTO connectors(id,uid,project,repo,secret,dataset) VALUES(?,?,?,?,?,?)",
                       (key, uid, project, name, secret, json.dumps(settings) if settings else None))
    await asyncio.to_thread(save)
    return {"id": key, "preview": snapshot}


def provenance(snapshot):
    if "issues" in snapshot:
        return {**{k: v for k, v in snapshot.items() if k != "issues"},
                "issueNumbers": [item["number"] for item in snapshot["issues"]]}
    return {**{k: snapshot[k] for k in ("kind", "name", "url", "path", "rowCount", "sampleCount",
                                        "digest", "clipped", "fetchedAt")},
            "columnCount": len(snapshot["columns"])}


@router.post("/{key}/preview")
async def preview(key: str, uid=Depends(owner)):
    def scope():
        with task_store.connection() as db:
            row = db.execute("SELECT project FROM connectors WHERE id=? AND uid=?", (key, uid)).fetchone()
            if not row:
                raise HTTPException(404, "连接不存在")
            return row[0]
    try:
        return await read(uid, key, await asyncio.to_thread(scope))
    except SourceError as exc:
        raise HTTPException(400, str(exc)) from None


@router.delete("/{key}")
def revoke(key: str, uid=Depends(owner)):
    with task_store.connection() as db:
        if not db.execute("DELETE FROM connectors WHERE uid=? AND id=?", (uid, key)).rowcount:
            raise HTTPException(404, "连接不存在")
        paused = db.execute("""UPDATE schedules SET enabled=0, requested=0
                               WHERE uid=? AND json_extract(spec,'$.connectorId')=?""", (uid, key)).rowcount
        return {"paused": paused}
