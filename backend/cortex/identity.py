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


_project: contextvars.ContextVar[dict | None] = contextvars.ContextVar("cortex_project", default=None)


def set_project(value: dict | None) -> None:
    _project.set(value)


def project() -> dict | None:
    return _project.get()


def agent_settings() -> dict:
    return (project() or {}).get("settings", {})


def workspace_id() -> str:
    scope = project()
    return scope["id"] if scope else user_id()


def set_identity(user_id: str, name: str, authenticated: bool = False) -> None:
    set_project(None)
    _current.set(Identity(user_id, name, authenticated))


_scheduled = contextvars.ContextVar("scheduled_run", default=False)


def set_scheduled(value: bool) -> None:
    _scheduled.set(value)


def scheduled() -> bool:
    return _scheduled.get()


_thread_id: contextvars.ContextVar[str] = contextvars.ContextVar("cortex_thread_id", default="")


def set_thread_id(thread_id: str) -> None:
    _thread_id.set(thread_id or "")


def thread_id() -> str:
    """The AG-UI thread id of the current run (empty outside a run)."""
    return _thread_id.get()


_auto_approve: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "cortex_auto_approve", default=False
)


def set_auto_approve(enabled: bool) -> None:
    """Whether the user turned on "自动授权" for this run (composer toggle)."""
    _auto_approve.set(bool(enabled))


def auto_approve() -> bool:
    """True when gated tools (exec) may run without the in-chat approval card."""
    return _auto_approve.get()


def user_id() -> str:
    """The acting user's id (used by tools that act on the user's workspace)."""
    return _current.get().user_id


def user_name() -> str:
    return _current.get().name


_run_id: contextvars.ContextVar[str] = contextvars.ContextVar("cortex_run_id", default="")


def set_run_id(value: str) -> None:
    _run_id.set(value)


def run_id() -> str:
    return _run_id.get()


def authenticated() -> bool:
    return _current.get().authenticated
