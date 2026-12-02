"""Shell exec in the user's Docker workspace (mirrors tools/exec.ts).

Gated by human-in-the-loop approval (config.APPROVAL_TOOLS) — but only for
DANGEROUS commands: read-only ones (ls, cat, git status, ...) run straight
through, while state-changing commands wait for the user's approval in chat.
The composer's "自动授权" toggle (identity.auto_approve) skips the wait for
the whole run. Risk classification lives in cortex/command_safety.
"""
from __future__ import annotations

from langchain_core.tools import tool

from .. import approval, command_safety, config, identity
from ..workspace_sandbox import WorkspaceError, exec_in_workspace


@tool
async def exec(command: str, timeoutMs: int = 20000) -> dict:
    """Run a shell command (bash) inside the user's own isolated workspace and return its output.
    Use when the user asks to run commands, inspect their workspace/files, check system info, or
    run scripts. Working directory is the workspace root. Returns exit code, stdout, stderr.
    Read-only commands (ls, cat, head, grep, find, git status, python3 --version, ...) run
    immediately; commands with side effects (writing/deleting files, installing packages,
    running scripts) require the user's approval in the chat before they run — UNLESS the
    user turned on 自动授权 in the chat input, in which case every command runs immediately.
    Never ask the user in plain text whether you may run a command; just run it and let the
    approval gate decide. Commands are terminated after a timeout (default 20s, max 60s).
    If the user rejects a command, the result has "rejected": true — do NOT retry it,
    explain and continue.

    Args:
        command: The shell command to execute, e.g. "ls -la" or "python3 script.py".
        timeoutMs: Timeout in milliseconds (default 20000, max 60000).
    """
    uid = identity.user_id()
    if not uid:
        raise WorkspaceError("no user identified for this request")
    if ("exec" in config.APPROVAL_TOOLS
            and not identity.auto_approve()
            and command_safety.is_gated("exec", {"command": command})):
        approved = await approval.wait_decision(uid, identity.thread_id(), "exec",
                                                {"command": command})
        if not approved:
            return {
                "command": command,
                "exitCode": None,
                "stdout": "",
                "stderr": "The user did not approve this command; it was not executed.",
                "timedOut": False,
                "rejected": True,
            }
    timeout = max(1000, min(timeoutMs or 20000, 60000))
    return await exec_in_workspace(uid, command, timeout)
