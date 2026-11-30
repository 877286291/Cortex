"""Per-request acting-user context.

Mastra scoped tools to the acting user via a requestContext. In FastAPI we set a
``contextvars.ContextVar`` right before invoking the agent; async tool nodes run
in the same task, so they read the same value. Mirrors setAuthContext +
CORTEX_USER_ID_KEY.
"""
from __future__ import annotations

import contextvars
from dataclasses import dataclass

DEFAULT = ("demo", "Aurora", False)


@dataclass
class Identity:
    user_id: str
    name: str
    authenticated: bool


_current: contextvars.ContextVar[Identity] = contextvars.ContextVar(
    "cortex_identity", default=Identity(*DEFAULT)
)


def set_identity(user_id: str, name: str, authenticated: bool = False) -> None:
    _current.set(Identity(user_id, name, authenticated))


def get_identity() -> Identity:
    return _current.get()


def user_id() -> str:
    """The acting user's id (used by tools that act on the user's workspace)."""
    return _current.get().user_id


def user_name() -> str:
    return _current.get().name
