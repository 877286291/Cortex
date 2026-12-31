import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from . import model_registry, knowledge, projects, stores
from .acting import resolve_identity

router = APIRouter(prefix="/agent/projects")


async def owner(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    ident = await resolve_identity(request)
    if not ident:
        raise HTTPException(401, "请先登录")
    return ident[0]


async def call(fn, *args):
    try:
        return await asyncio.to_thread(fn, *args)
    except knowledge.KnowledgeError as exc:
        raise HTTPException(400, str(exc)) from exc
    except projects.MissingProject as exc:
        raise HTTPException(404, "项目或会话不存在") from exc


class ProjectInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    notes: str = Field(default="", max_length=6000)
    archived: bool = False
    settings: projects.AgentSettings | None = None


@router.get("")
async def listing(uid=Depends(owner)):
    return await call(projects.list_projects, uid)


async def persist(uid, body, key=None):
    if body.settings and body.settings.model and not await call(model_registry.available, uid, body.settings.model):
        raise HTTPException(400, "所选模型不可用，请重新选择")
    if not body.name.strip():
        raise HTTPException(400, "请输入项目名称")
    return await call(projects.save, uid, body.name.strip(), body.notes.strip(), body.archived, key, body.settings)


@router.post("")
async def create(body: ProjectInput, uid=Depends(owner)):
    return await persist(uid, body)


@router.get("/{key}")
async def detail(key: str, uid=Depends(owner)):
    result = await call(projects.get, uid, key)
    result["facts"] = await call(stores.read_facts_sync, key)
    return result


@router.put("/{key}")
async def edit(key: str, body: ProjectInput, uid=Depends(owner)):
    return await persist(uid, body, key)


@router.post("/{key}/threads")
async def new_thread(key: str, uid=Depends(owner)):
    return {"id": await call(projects.new_thread, uid, key)}


async def owned_key(key: str, uid=Depends(owner)):
    await call(projects.get, uid, key)
    return key


class Source(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class Search(BaseModel):
    query: str = Field(min_length=1, max_length=500)


@router.get("/{key}/knowledge")
async def sources(key=Depends(owned_key)):
    return await call(knowledge.listing, key)


@router.post("/{key}/knowledge")
async def add_source(body: Source, key=Depends(owned_key)):
    return await call(knowledge.index, key, body.path)


@router.delete("/{key}/knowledge")
async def remove_source(body: Source, key=Depends(owned_key)):
    return await call(knowledge.remove, key, body.path)


@router.post("/{key}/knowledge/search")
async def search(body: Search, key=Depends(owned_key)):
    return await call(knowledge.search, key, body.query)


class SyncSource(Source):
    enabled: bool


@router.put("/{key}/knowledge/sync")
async def sync_source(body: SyncSource, key=Depends(owned_key)):
    return await call(knowledge.set_sync, key, body.path, body.enabled)
