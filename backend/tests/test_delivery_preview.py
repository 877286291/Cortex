"""Files opened from chat should always resolve to the delivered bytes."""
import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cortex import artifact_routes, artifacts, config, files, identity
from cortex.tools.bridge_tools import present_files


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "archive.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setattr(identity, "workspace_id", lambda: "alice")
    monkeypatch.setattr(artifact_routes, "resolve_identity", AsyncMock(return_value=("alice", "", True)))
    app = FastAPI()
    app.include_router(artifact_routes.router)
    with TestClient(app) as session:
        yield session


def test_chat_deliveries_pin_the_revision_and_survive_workspace_deletion(client):
    first = files.write_text_file("alice", "report.md", "week 1")
    second = files.edit_text_file("alice", "report.md", "1", "2")
    presented = asyncio.run(present_files.ainvoke({"items": [{"target": "./report.md"}]}))["items"][0]
    assert (first["version"], second["version"]) == (1, 2)
    assert first["artifactId"] != second["artifactId"] == presented["artifactId"]
    (files.workspace_root("alice") / "report.md").unlink()
    for item, expected in [(first, "week 1"), (second, "week 2"), (presented, "week 2")]:
        path = item.get("path") or item["target"]
        preview = client.get(f"/agent/artifacts/preview/{item['version']}",
                             params={"path": path, "artifactId": item["artifactId"]})
        assert preview.json()["content"] == expected
        assert client.get(f"/agent/artifacts/{item['artifactId']}").text == expected
    # Earlier present_files results only carry a path and version.
    assert client.get("/agent/artifacts/preview/1?path=report.md").json()["content"] == "week 1"
    artifacts.remove("alice", second["artifactId"])
    files.write_text_file("alice", "report.md", "replacement")
    stale = client.get("/agent/artifacts/preview/1", params={"path": "report.md", "artifactId": first["artifactId"]})
    assert stale.status_code == 404


def test_temporary_delivery_retains_expiry_when_capture_fails(client, monkeypatch):
    name = f"{config.WS_TMP_DIRNAME}/shot.png"
    entry = files.write_text_file("alice", name, "tmp")
    assert entry["temporaryDays"] == config.WS_TMP_MAX_AGE_S // 86400

    def full(*args):
        raise artifacts.ArchiveError("空间不足", 413)

    monkeypatch.setattr(artifacts, "capture_with_id", full)
    card = asyncio.run(present_files.ainvoke({"items": [{"target": name}]}))["items"][0]
    assert card["temporaryDays"] == entry["temporaryDays"]
    assert card["archiveError"] == "空间不足"
    assert "version" not in card


def test_office_preview_reads_only_the_owners_archived_bytes(client, tmp_path, monkeypatch):
    from cortex import office_preview

    monkeypatch.setattr(office_preview, "CACHE_ROOT", tmp_path / "preview")
    converted = []

    async def fake_convert(src, target):
        converted.append(src.read_bytes())
        target.write_bytes(b"%PDF" + converted[-1])
        return target

    monkeypatch.setattr(office_preview, "_convert", fake_convert)
    old = files.write_text_file("alice", "deck.pptx", "week 1")
    files.write_text_file("alice", "deck.pptx", "week 2")
    url = f"/agent/artifacts/{old['artifactId']}/pdf"
    assert client.head(url).status_code == 200
    assert client.get(url).content == b"%PDFweek 1"
    assert converted == [b"week 1"]
    monkeypatch.setattr(artifact_routes, "resolve_identity", AsyncMock(return_value=("bob", "", True)))
    assert client.get(url).status_code == 404
    assert client.get("/agent/artifacts/preview/1?path=deck.pptx").status_code == 404
