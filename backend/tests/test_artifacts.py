import asyncio
import hashlib
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cortex import artifact_routes, artifacts, config, files, identity, projects
from cortex.tools.bridge_tools import present_files


@pytest.fixture(autouse=True)
def setup(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "library.db")
    monkeypatch.setattr(config, "PROJECT_DB", tmp_path / "projects.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setattr(identity, "thread_id", lambda: "chat1")
    monkeypatch.setattr(identity, "run_id", lambda: "run1")


def test_revisions_and_external_backup():
    files.write_text_file("alice", "docs/成果.md", "a")
    files.edit_text_file("alice", "docs/成果.md", "a", "b")
    versions = artifacts.listing("alice")
    assert [v["source"] for v in versions] == ["edit", "write"]
    assert versions[0]["threadId"] == "chat1" and versions[0]["runId"] == "run1"
    assert artifacts.capture("alice", "./docs/成果.md") == 2
    head, first = versions
    path = files.workspace_root("alice") / head["path"]
    path.write_text("external")
    assert artifacts.restore("alice", first["id"], head["id"]) == 4
    assert path.read_text() == "a"
    current, backup, *_ = artifacts.listing("alice")
    assert current["restoredFrom"] == 1
    assert artifacts.download("alice", backup["id"])[1] == b"external"
    with pytest.raises(artifacts.ArchiveError, match="新版本"):
        artifacts.restore("alice", first["id"], head["id"])
    path.unlink()
    artifacts.restore("alice", backup["id"], current["id"])
    assert path.read_text() == "external"


def test_explicit_scratch_and_binary(monkeypatch):
    monkeypatch.setattr(identity, "user_id", lambda: "alice")
    files.write_text_file("alice", ".tmp/data.bin", "scratch")
    assert not artifacts.listing("alice")
    path = files.workspace_root("alice") / ".tmp/data.bin"
    path.write_bytes(b"\x00\xff")
    result = asyncio.run(present_files.ainvoke({"items": [
        {"target": ".tmp/data.bin", "label": "file"},
        {"target": "https://example.org", "label": "link"},
    ]}))
    assert result["items"][0]["version"] == 1
    path.unlink()
    row, = artifacts.listing("alice")
    assert artifacts.download("alice", row["id"])[1] == b"\x00\xff"


def test_owner_and_path_boundaries(tmp_path):
    files.write_text_file("alice", "sub/a.txt", "foo")
    key = artifacts.listing("alice")[0]["id"]
    assert artifacts.listing("bob") == []
    for func, args in [(artifacts.download, (key,)), (artifacts.remove, (key,)),
                       (artifacts.restore, (key, key))]:
        with pytest.raises(artifacts.ArchiveError):
            func("bob", *args)
    root = files.workspace_root("alice")
    (root / "sub").rename(root / "other")
    (root / "sub").symlink_to(tmp_path)
    with pytest.raises(OSError):
        artifacts.restore("alice", key, key)
    assert not (tmp_path / "a.txt").exists()
    for unsafe in ["../other", "/etc", "USER.md", ".skills/data", "conversations.jsonl"]:
        with pytest.raises(artifacts.ArchiveError):
            artifacts.capture("alice", unsafe)


def test_quota_and_deduplication(monkeypatch):
    monkeypatch.setattr(config, "ARTIFACT_USER_LIMIT", 3)
    files.write_text_file("alice", "one/a", "abc")
    files.write_text_file("alice", "two/a", "abc")
    with pytest.raises(artifacts.ArchiveError):
        files.write_text_file("alice", "one/a", "def")
    assert (files.workspace_root("alice") / "one/a").read_text() == "abc"
    one, two = artifacts.listing("alice")
    artifacts.remove("alice", one["id"])
    assert artifacts.download("alice", two["id"])[1] == b"abc"
    artifacts.remove("alice", two["id"])
    assert (files.workspace_root("alice") / "two/a").exists()


def test_routes(monkeypatch):
    app = FastAPI()
    app.include_router(artifact_routes.router)
    client = TestClient(app)
    url = "/agent/artifacts"
    assert client.get(url).status_code == 401
    monkeypatch.setattr(artifact_routes, "resolve_identity", AsyncMock(return_value=("alice", "", True)))
    files.write_text_file("alice", "report.txt", "one")
    path = files.workspace_root("alice") / "report.txt"
    path.write_text("two")
    assert client.post(url, json={"path": "report.txt"}).json()["version"] == 2
    head, first = client.get(url).json()["versions"]
    assert client.get(f"{url}/{first['id']}").content == b"one"
    result = client.post(f"{url}/{first['id']}/restore", json={"latestId": head["id"]})
    assert result.json() == {"version": 3}
    assert client.delete(f"{url}/{head['id']}").status_code == 409
    assert path.read_text() == "one"


def test_tracked_uploads_diff_and_input_exclusion(monkeypatch):
    from cortex import workspace_sandbox as ws
    monkeypatch.setattr(ws, "ensure_workspace", AsyncMock())
    monkeypatch.setattr(ws, "_enforce_storage_limit", AsyncMock())
    monkeypatch.setattr(ws, "_chown_ws", lambda paths: None)
    asyncio.run(ws.upload_file("alice", "doc.txt", b"original\n"))
    assert not artifacts.listing("alice")
    artifacts.capture("alice", "uploads/doc.txt")
    asyncio.run(ws.upload_files("alice", [("doc.txt", b"changed\n")], "uploads"))
    head, first = artifacts.listing("alice")
    assert head["source"] == "upload"
    assert artifacts.compare("alice", head["id"])[1:] == ["-original\n", "+changed\n"]
    with pytest.raises(artifacts.ArchiveError):
        artifacts.compare("bob", head["id"])
    with pytest.raises(artifacts.ArchiveError):
        artifacts.compare("alice", first["id"])
    asyncio.run(ws.upload_files("alice", [("doc.txt", b"final")], "uploads"))
    assert artifacts.listing("alice")[0]["version"] == 3


def test_first_agent_overwrite_preserves_existing_file_and_binary_diff_fails():
    path = files.workspace_root("alice") / "original.txt"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"\x00original")
    files.write_text_file("alice", "original.txt", "new")
    head, old = artifacts.listing("alice")
    assert old["source"] == "backup"
    assert artifacts.download("alice", old["id"])[1] == b"\x00original"
    with pytest.raises(artifacts.ArchiveError):
        artifacts.compare("alice", head["id"])


def test_each_task_keeps_its_snapshot_when_content_is_reused(monkeypatch):
    files.write_text_file("alice", "report.txt", "first")
    monkeypatch.setattr(identity, "run_id", lambda: "run2")
    artifacts.capture("alice", "report.txt", "present")
    monkeypatch.setattr(identity, "run_id", lambda: "run3")
    files.write_text_file("alice", "report.txt", "updated")
    assert len(artifacts.listing("alice")) == 2
    for run in ("run1", "run2"):
        row, = artifacts.listing("alice", "chat1", run)
        assert artifacts.download("alice", row["id"])[1] == b"first"
    assert artifacts.listing("alice", "chat1", "run3")[0]["version"] == 2
    assert not artifacts.listing("bob", "chat1", "run1")


@pytest.mark.parametrize("operation", ["restore", "write", "edit", "upload"])
def test_commit_failure_preserves_unarchived_draft(monkeypatch, operation):
    files.write_text_file("alice", "report.md", "V1")
    path = files.workspace_root("alice") / "report.md"
    path.write_text("draft")
    head, = artifacts.listing("alice")
    connect = sqlite3.connect

    def fail_commit(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorizer(op, arg, *_):
            if op == sqlite3.SQLITE_TRANSACTION and arg == "COMMIT":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorizer)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", fail_commit)
        with pytest.raises(sqlite3.DatabaseError):
            if operation == "restore":
                artifacts.restore("alice", head["id"], head["id"])
            else:
                artifacts.write("alice", "report.md", b"V2", operation)
    assert path.read_text() == "draft"
    assert artifacts.listing("alice") == [head]


def test_account_quota_spans_private_projects_without_granting_cross_workspace_access(monkeypatch):
    monkeypatch.setattr(config, "ARTIFACT_USER_LIMIT", 3)
    one, two = [projects.save("alice", name, "")["id"] for name in ("one", "two")]
    foreign = projects.save("bob", "other", "")["id"]
    files.write_text_file("alice", "personal.txt", "abc")
    for project in (one, two):
        files.write_text_file(project, "shared.txt", "abc")
    files.write_text_file(foreign, "other.txt", "def")
    shared, = artifacts.listing(one)
    for scope in ("alice", two, foreign):
        with pytest.raises(artifacts.ArchiveError):
            artifacts.download(scope, shared["id"])
    for scope in ("alice", two):
        artifacts.remove(scope, artifacts.listing(scope)[0]["id"])
        with pytest.raises(artifacts.ArchiveError, match="空间不足"):
            files.write_text_file(two, "different.txt", "def")
    assert artifacts.download(one, shared["id"])[1] == b"abc"
    artifacts.remove(one, shared["id"])
    files.write_text_file(two, "different.txt", "def")
    assert artifacts.download(foreign, artifacts.listing(foreign)[0]["id"])[1] == b"def"


@pytest.mark.parametrize(("path", "media"), [
    ("photo.PNG", "image/png"),
    ("file.pdf", "application/octet-stream"),
    ("code.html", None),
    ("vector.svg", None),
])
def test_archived_inline_preview_is_opt_in_and_type_limited(monkeypatch, path, media):
    app = FastAPI()
    app.include_router(artifact_routes.router)
    monkeypatch.setattr(artifact_routes, "resolve_identity", AsyncMock(return_value=("alice", "", True)))
    version = artifacts.write_with_id("alice", path, b"first", "write")
    assert artifacts.capture_with_id("alice", path, "present") == version
    artifacts.write("alice", path, b"second", "write")
    with TestClient(app) as client:
        url = "/agent/artifacts/" + str(version["id"])
        assert client.get(url).headers["content-disposition"].startswith("attachment;")
        response = client.get(url, params={"inline": 1})
        assert response.content == b"first"
        assert response.headers["content-type"] == (media or "application/octet-stream")
        assert client.head(url, params={"inline": 1}).headers["content-type"] == response.headers["content-type"]
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["content-disposition"].startswith("inline;" if media else "attachment;")


def test_failure_after_swap_only_defers_recovery_marker_cleanup(monkeypatch):
    files.write_text_file("alice", "report.txt", "first")
    path = files.workspace_root("alice") / "report.txt"
    path.write_text("draft")
    initial, = artifacts.listing("alice")
    connect = sqlite3.connect

    def fail_after_replace(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorizer(op, arg, *_):
            if op == sqlite3.SQLITE_TRANSACTION and arg == "COMMIT" and path.read_text() != "draft":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorizer)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", fail_after_replace)
        assert artifacts.restore("alice", initial["id"], initial["id"]) == 3
    assert path.read_text() == "first"
    latest, backup, original = artifacts.listing("alice")
    assert latest["source"] == "restore"
    assert artifacts.download("alice", backup["id"])[1] == b"draft"
    assert original == initial
    assert artifacts.restore("alice", latest["id"], latest["id"]) == 3


def test_racing_external_edit_is_not_lost_and_failed_write_releases_quota(monkeypatch):
    files.write_text_file("alice", "report.txt", "one")
    path = files.workspace_root("alice") / "report.txt"
    path.write_text("two")
    monkeypatch.setattr(config, "ARTIFACT_USER_LIMIT", 9)
    monkeypatch.setattr(identity, "run_id", lambda: "run2")
    connect = sqlite3.connect

    class ConcurrentEdit(sqlite3.Connection):
        def commit(self):
            saving = self.in_transaction
            super().commit()
            if saving:
                path.write_text("modified during commit")

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", lambda *a, **kw: connect(*a, **kw, factory=ConcurrentEdit))
        with pytest.raises(artifacts.ArchiveError) as error:
            files.write_text_file("alice", "report.txt", "new")
        assert error.value.status == 409
    assert path.read_text() == "modified during commit"
    assert not artifacts.listing("alice", "chat1", "run2")
    backup, original = artifacts.listing("alice")
    assert artifacts.download("alice", backup["id"])[1] == b"two"
    assert artifacts.download("alice", original["id"])[1] == b"one"
    files.write_text_file("alice", "other.txt", "abc")


def test_racing_file_creation_preserves_previous_delivery(monkeypatch):
    files.write_text_file("alice", "same.txt", "one")
    path = files.workspace_root("alice") / "same.txt"
    path.unlink()
    link = os.link

    def race(*args, **kwargs):
        path.write_text("created separately")
        return link(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "link", race)
        with pytest.raises(artifacts.ArchiveError) as error:
            files.write_text_file("alice", "same.txt", "one")
        assert error.value.status == 409
    assert path.read_text() == "created separately"
    delivered, = artifacts.listing("alice", "chat1", "run1")
    assert artifacts.download("alice", delivered["id"])[1] == b"one"


def test_old_library_keeps_revision_ids_deliveries_and_account_limit(monkeypatch):
    project = projects.save("alice", "legacy", "")["id"]
    # Pre-accounting archives stored duplicate content under workspace keys.
    with closing(sqlite3.connect(config.ARTIFACT_DB)) as db, db:
        db.executescript("""
            CREATE TABLE blobs(uid TEXT, digest TEXT, size INTEGER, content BLOB, PRIMARY KEY(uid,digest));
            CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, path TEXT,
                version INTEGER, digest TEXT, size INTEGER, createdAt INTEGER, source TEXT,
                threadId TEXT, runId TEXT, restoredFrom INTEGER, UNIQUE(uid,path,version));
            CREATE TABLE deliveries(uid TEXT,thread TEXT,run TEXT,revision INTEGER,
                PRIMARY KEY(uid,thread,run,revision));
        """)
        for revision, uid, version, content in [(11, "alice", 1, b"abc"), (12, project, 1, b"abc"),
                                                (13, project, 2, b"def"), (14, "bob", 1, b"abc")]:
            digest = hashlib.sha256(content).hexdigest()
            db.execute("INSERT INTO blobs VALUES (?,?,3,?)", (uid, digest, content))
            db.execute("INSERT INTO versions VALUES(?,?,'file.txt',?,?,3,1,'write','chat','run',NULL)",
                       (revision, uid, version, digest))
            db.execute("INSERT INTO deliveries VALUES(?,'chat','run',?)", (uid, revision))
    monkeypatch.setattr(config, "ARTIFACT_USER_LIMIT", 7)
    assert [r["id"] for r in artifacts.listing(project, "chat", "run")] == [13, 12]
    assert artifacts.download(project, 12)[1] == artifacts.download("alice", 11)[1] == b"abc"
    assert artifacts.compare(project, 13)[1:] == ["-abc", "+def"]
    files.write_text_file("alice", "tiny", "a")
    with pytest.raises(artifacts.ArchiveError, match="空间不足"):
        files.write_text_file(project, "next", "b")
    artifacts.remove(project, 13)
    assert artifacts.download("alice", 11)[1] == artifacts.download("bob", 14)[1] == b"abc"
    files.write_text_file("alice", "next", "ghi")


def test_concurrent_archives_share_one_quota(monkeypatch):
    monkeypatch.setattr(config, "ARTIFACT_USER_LIMIT", 3)
    scopes = ["alice", projects.save("alice", "project", "")["id"]]
    gate = Barrier(len(scopes))

    def store(scope):
        gate.wait(timeout=5)
        try:
            files.write_text_file(scope, "report.md", "abc" if scope == "alice" else "def")
            return 201
        except artifacts.ArchiveError as exc:
            return exc.status

    with ThreadPoolExecutor(max_workers=2) as workers:
        assert sorted(workers.map(store, scopes)) == [201, 413]
    assert sum(len(artifacts.listing(scope)) for scope in scopes) == 1
    assert sum((files.workspace_root(scope) / "report.md").exists() for scope in scopes) == 1


def test_failed_swap_in_unavailable_workspace_does_not_block_other_accounts(monkeypatch):
    files.write_text_file("alice", "draft.md", "before")
    path = files.workspace_root("alice") / "draft.md"
    path.write_text("unsaved")
    with monkeypatch.context() as patch:
        def fail_rename(*args, **kwargs):
            raise OSError("read-only workspace")

        patch.setattr(os, "replace", fail_rename)
        with pytest.raises(OSError):
            files.write_text_file("alice", "draft.md", "after")
    with monkeypatch.context() as patch:
        stat = os.stat

        def deny_draft(name, *args, **kwargs):
            if name == "draft.md":
                raise PermissionError("unavailable")
            return stat(name, *args, **kwargs)

        patch.setattr(os, "stat", deny_draft)
        files.write_text_file("bob", "report.txt", "independent")
        assert len(artifacts.listing("bob")) == 1
    backup, original = artifacts.listing("alice")
    assert path.read_text() == "unsaved"
    assert artifacts.download("alice", backup["id"])[1] == b"unsaved"
    assert artifacts.download("alice", original["id"])[1] == b"before"
