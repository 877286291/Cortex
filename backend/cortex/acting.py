"""Acting-user resolution shared by the AG-UI route and the workspace routes.

    ``cortex_token`` cookie  -> authenticated session

Login is mandatory: a request without a valid session resolves to ``None``
and callers must reject it with 401.
"""
from __future__ import annotations

from typing import Optional

from .auth.users import user_from_token

_COOKIE = "cortex_token"


def resolve_identity(request) -> Optional[tuple[str, str, bool]]:
    """Return ``(user_id, name, authenticated)`` for a valid session, else ``None``."""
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
    return None
