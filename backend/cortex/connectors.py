"""Private, workspace-bound connections. Only the worker can unwrap credentials."""
import asyncio
import os
import re
from uuid import uuid4

from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr, ValidationError

from . import github_issues, projects, task_store
from .acting import resolve_identity
from .github_issues import SourceError

router = APIRouter(prefix="/agent/connectors")
REVOKED = "数据源已撤销或不属于此工作空间，请编辑计划重新绑定"


class GitHubInput(BaseModel, extra="forbid", str_strip_whitespace=True):
    repository: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}$")
    projectId: str | None = None
    token: SecretStr | None = None


def cipher():
    try:
        return Fernet(os.environ.get("CORTEX_CONNECTOR_KEY", "").encode())
    except ValueError:
        raise SourceError("服务尚未配置有效的 CORTEX_CONNECTOR_KEY，暂时只能连接公开仓库") from None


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
        row = db.execute("SELECT repo,secret FROM connectors WHERE id=? AND uid=? AND project IS ?",
                         (key, uid, project)).fetchone()
    if not row:
        raise SourceError(REVOKED)
    return row


async def read(uid, key, project):
    repo, secret = await asyncio.to_thread(lookup, uid, key, project)
    try:
        token = cipher().decrypt(secret).decode() if secret else None
    except InvalidToken:
        raise SourceError("无法解密凭据，请重新连接仓库") from None

    async def check():
        await asyncio.to_thread(lookup, uid, key, project)

    return await github_issues.read(repo, token, check)


@router.get("")
def listing(uid=Depends(owner)):
    with task_store.connection() as db:
        rows = db.execute("""SELECT c.id,c.repo,c.project,c.secret IS NOT NULL,
            (SELECT count(*) FROM schedules s WHERE s.uid=c.uid AND json_extract(s.spec,'$.connectorId')=c.id)
            FROM connectors c WHERE c.uid=? ORDER BY c.rowid DESC""", (uid,))
        return [dict(id=k, repository=r, projectId=p, authenticated=bool(a), plans=n) for k, r, p, a, n in rows]


@router.post("/github")
async def create(request: Request, uid=Depends(owner)):
    # Never echo submitted tokens in validation errors.
    try:
        spec = GitHubInput.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(422, "请使用 owner/repository 格式填写仓库") from None
    if spec.repository.split("/")[1] in (".", ".."):
        raise HTTPException(422, "仓库名称无效")
    if spec.projectId is not None:
        try:
            await asyncio.to_thread(projects.get, uid, spec.projectId)
        except projects.MissingProject:
            raise HTTPException(404, "项目不存在") from None
    token = spec.token.get_secret_value().strip() if spec.token else ""
    if token and not re.fullmatch(r"[A-Za-z0-9_]{10,512}", token):
        raise HTTPException(422, "请检查令牌格式")
    try:
        secret = cipher().encrypt(token.encode()) if token else None
        snapshot = await github_issues.read(spec.repository, token)
    except SourceError as exc:
        raise HTTPException(400, str(exc)) from None
    key = uuid4().hex

    def save():
        with task_store.connection() as db:
            db.execute("INSERT INTO connectors(id,uid,project,repo,secret) VALUES(?,?,?,?,?)",
                       (key, uid, spec.projectId, spec.repository, secret))
    await asyncio.to_thread(save)
    return {"id": key, "preview": snapshot}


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
