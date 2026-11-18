"""Acting-user resolution shared by the AG-UI route and the workspace routes.

Mirrors resolveIdentity in src/auth/users.ts:
    1. ``cortex_token`` cookie  -> authenticated session
    2. ``x-user-id`` header     -> trusted simple client (scripts/dev)
    3. demo identity            -> unauthenticated fallback
"""
from __future__ import annotations

import re

from . import identity
from .auth.users import user_from_token

_COOKIE = "cortex_token"


def resolve_identity(request) -> tuple[str, str, bool]:
    """Return ``(user_id, name, authenticated)`` for the given request."""
    raw = request.headers.get("cookie") or ""
    token = None
    for part in raw.split(";"):
        part = part.strip()
        if part.startswith(_COOKIE + "="):
            token = part[len(_COOKIE) + 1:]
            break
    if token:
        u = user_from_token(token)
        if u:
            return u["id"], u["name"], True
    hdr = (request.headers.get("x-user-id") or "").strip()
    if hdr:
        key = re.sub(r"[^a-z0-9._-]", "", hdr.lower())
        if len(key) >= 2:
            return key, key, False
    return identity.DEFAULT
