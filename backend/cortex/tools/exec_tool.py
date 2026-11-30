"""Shell exec in the user's Docker workspace (mirrors tools/exec.ts)."""
from __future__ import annotations

from langchain_core.tools import tool

from .. import identity
from ..workspace_sandbox import WorkspaceError, exec_in_workspace


@tool
async def exec(command: str, timeoutMs: int = 20000) -> dict:
    """Run a shell command (bash) inside the user's own isolated workspace and return its output.
    Use when the user asks to run commands, inspect their workspace/files, check system info, or
    run scripts. Working directory is the workspace root. Returns exit code, stdout, stderr.
    Commands are terminated after a timeout (default 20s, max 60s).

    Args:
        command: The shell command to execute, e.g. "ls -la" or "python3 script.py".
        timeoutMs: Timeout in milliseconds (default 20000, max 60000).
    """
    uid = identity.user_id()
    if not uid:
        raise WorkspaceError("no user identified for this request")
    timeout = max(1000, min(timeoutMs or 20000, 60000))
    return await exec_in_workspace(uid, command, timeout)
