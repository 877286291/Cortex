"""File tools: read / write / edit / glob / grep (mirrors the TS versions)."""
from __future__ import annotations

import asyncio

from langchain_core.tools import tool

from .. import identity, files
from .reuse import reuse


def _uid():
    uid = identity.workspace_id()
    if not uid:
        raise ValueError("no user identified for this request")
    return uid


@tool
async def read(path: str, offset: int = 1, limit: int = 2000) -> dict:
    """Read a workspace file by relative path (e.g. "src/app.py"); returns line-numbered content.
    Big files are paged via offset/limit. Use to inspect a file before editing it.

    Args:
        path: Workspace-relative file path (no leading "/").
        offset: 1-based first line to return (default 1).
        limit: Max lines to return (default 2000).
    """
    # files.* are synchronous disk I/O — off the event loop (a run streams
    # over SSE on the same loop). to_thread propagates the contextvars, so
    # _uid() may read the acting user.
    uid = _uid()

    def version():
        try:
            stat = files.resolve_in_workspace(uid, path).stat()
        except OSError:
            raise FileNotFoundError("not found (not a file)") from None
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns

    key = ("read", path, offset, limit, await asyncio.to_thread(version))
    return await reuse(key, lambda: asyncio.to_thread(files.read_text_file, uid, path, offset, limit),
                       ttl=60)


@tool
async def write(path: str, content: str) -> dict:
    """Create a new file or fully overwrite one in the workspace. Parent dirs are created.

    Args:
        path: Workspace-relative file path (no leading "/").
        content: Full file content to write.
    """
    return await asyncio.to_thread(files.write_text_file, _uid(), path, content)


@tool
async def edit(path: str, old_string: str, new_string: str, replace_all: bool = False) -> dict:
    """Replace an EXACT string in an existing file (old_string must match byte-for-byte and be
    unique, else set replace_all=true). Read the file first to copy the exact text.

    Args:
        path: Workspace-relative file path.
        old_string: Exact text to find (must be present).
        new_string: Text to replace it with.
        replace_all: Replace every occurrence (default false).
    """
    return await asyncio.to_thread(files.edit_text_file, _uid(), path, old_string, new_string, replace_all)


@tool
async def glob(pattern: str) -> dict:
    """Find files by name pattern ("src/**/*.py", "*.md").

    Args:
        pattern: Glob pattern (supports **, *, ?).
    """
    # _walk_files is a recursive directory walk (up to 20k entries) — off the
    # event loop.
    return await reuse(("glob", pattern), lambda: asyncio.to_thread(files.glob_files, _uid(), pattern))


@tool
async def grep(pattern: str, dir: str | None = None, include: str | None = None,
               caseSensitive: bool = True, maxMatches: int | None = None) -> dict:
    """Search file contents by regex, returning file:line:text matches.

    Args:
        pattern: Regular expression to search for.
        dir: Optional workspace-relative subdirectory.
        include: Optional glob filter on file path, e.g. "*.py".
        caseSensitive: Case-sensitive match (default true).
        maxMatches: Max matches to return (default 200).
    """
    # grep reads every workspace file (up to 256KB each) — off the event loop.
    return await reuse(
        ("grep", pattern, dir, include, caseSensitive, maxMatches),
        lambda: asyncio.to_thread(files.grep_files, _uid(), pattern, dir=dir, include=include,
                                  case_sensitive=caseSensitive, max_matches=maxMatches),
    )
