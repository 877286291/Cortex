"""Chat attachments have distinct paths even when names repeat."""
import asyncio
from unittest.mock import AsyncMock

from cortex import config, files, workspace_sandbox as ws


def test_chat_attachments_keep_unicode_and_never_replace_a_file(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "archive.db")
    monkeypatch.setattr(ws, "ensure_workspace", AsyncMock())
    monkeypatch.setattr(ws, "_enforce_storage_limit", AsyncMock())

    async def upload():
        first = await ws.upload_file("alice", "收入.csv", b"10")
        second = await ws.upload_file("alice", "支出.csv", b"5")
        repeated = await asyncio.gather(
            ws.upload_file("alice", "收入.csv", b"100"),
            ws.upload_file("alice", "收入.csv", b"200"),
        )
        return [item["path"] for item in (first, second, *repeated)]

    paths = asyncio.run(upload())
    assert paths[:2] == ["uploads/收入.csv", "uploads/支出.csv"]
    assert all(path.startswith("uploads/") and path.endswith(".csv") for path in paths)
    assert [(files.workspace_root("alice") / path).read_bytes() for path in paths] == [
        b"10", b"5", b"100", b"200",
    ]
