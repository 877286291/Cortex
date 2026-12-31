"""Shell exec in the user's Docker workspace (mirrors tools/exec.ts).

Gated by human-in-the-loop approval (config.APPROVAL_TOOLS) — but only for
DANGEROUS commands: read-only ones (ls, cat, git status, ...) run straight
through, while state-changing commands wait for the user's approval in chat.
The composer's "自动授权" toggle (identity.auto_approve) skips the wait for
the whole run. Risk classification lives in cortex/command_safety.
"""
from __future__ import annotations

from typing import Annotated

from langchain_core.tools import InjectedToolCallId, tool
from pydantic import Field

from .. import approval, command_safety, identity
from ..agents.parallel_files import current
from ..workspace_sandbox import WorkspaceError, exec_in_workspace


@tool
async def exec(command: Annotated[str, Field(pattern=r"\S")], timeoutMs: int = 20000,
               tool_call_id: Annotated[str, InjectedToolCallId] = "") -> dict:
    """Run bash in the workspace for scripts, tests and commands. Prefer file tools for file access.
    Returns exitCode, stdout and stderr. Timeout defaults to 20s (max 60s).
    The platform handles approvals for side effects. If rejected, do not retry or bypass.
    """
    uid = identity.user_id()
    if not uid:
        raise WorkspaceError("no user identified for this request")
    worker = current.get()
    if worker and worker.delegated and command_safety.classify(command)[0]:
        return {"exitCode": None, "rejected": True, "error": "并行子任务中的变更命令需由协调器串行执行"}
    if (approval.requires_review("exec")
            and command_safety.is_gated("exec", {"command": command})):
        approved = await approval.wait_decision(uid, identity.thread_id(), tool_call_id, command)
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
    return await exec_in_workspace(identity.workspace_id(), command, timeout)
