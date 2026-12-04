"""Auth HTTP routes (port of src/auth/routes.ts).

    POST /auth/register   { username, password, name? } -> 201 { user, token }
    POST /auth/login      { username, password }        -> 200 { user, token }
    POST /auth/logout                              -> 204
    GET  /auth/me                                  -> 200 { user } | 401 { user: null }

Sessions ride a ``cortex_token`` cookie (7 days, HttpOnly, SameSite=Lax). The token is
also returned in the body so non-browser clients can use it directly.
"""
from __future__ import annotations

import asyncio
import json
from typing import Optional

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from .. import config
from . import users

router = APIRouter()

_COOKIE_TTL_S = 7 * 24 * 3600


class RegisterIn(BaseModel):
    username: str
    password: str
    name: Optional[str] = None


class LoginIn(BaseModel):
    username: str
    password: str


def _cookie_path() -> str:
    return f"/; Path=/; Max-Age={_COOKIE_TTL_S}; HttpOnly; SameSite=Lax"


def _json(obj, status: int = 200) -> Response:
    return Response(content=json.dumps(obj, ensure_ascii=False), status_code=status,
                    media_type="application/json")


def _err(status: int, message: str) -> Response:
    return _json({"error": message}, status)


def _session_cookie(request: Request) -> Optional[str]:
    raw = request.headers.get("cookie")
    if not raw:
        return None
    for part in raw.split(";"):
        part = part.strip()
        if part.startswith(config.AUTH_COOKIE_NAME + "="):
            return part[len(config.AUTH_COOKIE_NAME) + 1:]
    return None


@router.post("/auth/register")
async def register(body: RegisterIn):
    # scrypt (N=16384) is a ~100ms+ CPU spin and the session write is SQLite
    # I/O — both off the event loop so they can't stall live SSE streams.
    try:
        out = await asyncio.to_thread(users.register_user, body.username, body.password, body.name or "")
        resp = _json(out, 201)
        resp.headers["set-cookie"] = f"{config.AUTH_COOKIE_NAME}={out['token']}; {_cookie_path()}"
        return resp
    except users.AuthError as e:
        return _err(e.status, e.args[0])
    except Exception:
        return _err(500, "register failed")


@router.post("/auth/login")
async def login(body: LoginIn):
    try:
        out = await asyncio.to_thread(users.login_user, body.username, body.password)
        resp = _json(out, 200)
        resp.headers["set-cookie"] = f"{config.AUTH_COOKIE_NAME}={out['token']}; {_cookie_path()}"
        return resp
    except users.AuthError as e:
        return _err(e.status, e.args[0])
    except Exception:
        return _err(500, "login failed")


@router.post("/auth/logout")
async def logout(request: Request):
    await asyncio.to_thread(users.logout_user, _session_cookie(request))
    return Response(status_code=204,
                    headers={"set-cookie": f"{config.AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"})


@router.get("/auth/me")
async def me(request: Request):
    user = await asyncio.to_thread(users.user_from_token, _session_cookie(request))
    if user:
        return _json({"user": user}, 200)
    return _json({"user": None}, 401)
