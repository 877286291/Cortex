"""Restart checkpoints for completed, local, read-only LangGraph tool rounds."""
from __future__ import annotations

import hashlib
import json

from langchain_core.messages import AIMessage, ToolMessage

from .. import files, identity
from ..tools.table import sources_unchanged

SAFE = frozenset({"read", "calculator", "unit", "analyze_table"})


def _digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def capture(messages):
    """Require complete call/result pairs. Never journal model reasoning or raw file text."""
    rounds = []
    calls = {}
    for msg in messages:
        if isinstance(msg, AIMessage) and msg.tool_calls and not calls:
            calls = {c["id"]: c for c in msg.tool_calls}
            if len(calls) != len(msg.tool_calls) or any(c["name"] not in SAFE for c in calls.values()):
                return None
            rounds.append([])
        elif isinstance(msg, ToolMessage) and msg.status == "success":
            call = calls.pop(msg.tool_call_id, None)
            if not call or call["name"] != msg.name or not isinstance(msg.content, str):
                return None
            try:
                data = json.loads(msg.content)
            except (ValueError, RecursionError):
                return None
            if (not isinstance(data, dict) or data.get("error") or data.get("ok") is False
                    or data.get("remaining") or data.get("resolvedFrom")):
                return None
            if msg.name == "read":
                data = {"digest": _digest(data)}
            rounds[-1].append(dict(call=call, data=data))
        else:
            return None
    return rounds if rounds and not calls and len(rounds) <= 24 else None


def restore(rounds, allowed):
    """Rebuild trusted tool messages only after rechecking permissions and local sources."""
    messages = []
    try:
        for batch in rounds:
            messages.append(AIMessage(content="", tool_calls=[item["call"] for item in batch]))
            for item in batch:
                call, data = item["call"], item["data"]
                name = call["name"]
                if name not in SAFE or name not in allowed:
                    return []
                if name == "read":
                    args = call["args"]
                    current = files.read_text_file(identity.workspace_id(), args["path"],
                                                   args.get("offset", 1), args.get("limit", 2000))
                    if _digest(current) != data["digest"]:
                        return []
                    data = current
                if name == "analyze_table" and not sources_unchanged(data):
                    return []
                messages.append(ToolMessage(name=name, tool_call_id=call["id"],
                                            content=json.dumps(data, ensure_ascii=False)))
    except (KeyError, TypeError, ValueError, OSError):
        return []
    return messages
