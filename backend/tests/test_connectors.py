import asyncio
import datetime as dt
import json

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from cortex import background_runs as runs, config, connectors, github_issues, projects, schedules, task_store

ROOT = "/agent/connectors"
OWNER = ("alice", "Alice", True)
TOKEN = "github_pat_test_only_123"
REPO = "example/project"
PLAN = dict(name="周报", prompt="生成周报", frequency="weekly", at="15:00", timezone="UTC")


@pytest.fixture
def app(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    monkeypatch.setattr(config, "PROJECT_DB", tmp_path / "projects.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    monkeypatch.setenv("CORTEX_CONNECTOR_KEY", Fernet.generate_key().decode())
    task_store.initialize()
    api = FastAPI()
    api.include_router(connectors.router)
    api.dependency_overrides[connectors.owner] = lambda: "alice"
    calls = []

    async def fake(client, repo, since, number):
        calls.append((repo, client.headers.get("authorization"), number))
        recent = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        row = dict(number=1, title="private title", state="open", created_at=recent,
                   updated_at=recent, closed_at=None, body=TOKEN)
        if number == 1:
            return [row, dict(row, number=2, pull_request={})], True
        return [row, dict(row, number=3, state="closed", closed_at=recent, created_at="2020-01-01T00:00:00Z")], False

    monkeypatch.setattr(github_issues, "page", fake)
    return api, TestClient(api), calls


def connect(client, project=None):
    response = client.post(ROOT + "/github", json=dict(repository=REPO, token=TOKEN, projectId=project))
    assert response.status_code == 200
    assert TOKEN not in response.text
    return response.json()["id"]


def test_authorization_and_secret(app, monkeypatch):
    api, client, calls = app
    project = projects.save("alice", "P", "")["id"]
    key = connect(client, project)
    item = ROOT + "/" + key
    listing = client.get(ROOT)
    assert TOKEN not in listing.text and listing.json()[0]["authenticated"]
    assert calls == [(REPO, "Bearer " + TOKEN, i) for i in (1, 2)]
    with task_store.connection() as db:
        assert TOKEN.encode() not in db.execute("SELECT secret FROM connectors").fetchone()[0]
    preview = client.post(item + "/preview").json()
    assert [i["number"] for i in preview["issues"]] == [1, 3]
    assert (preview["updated"], preview["created"], preview["closed"], preview["openAmongUpdated"]) == (2, 1, 1, 1)
    assert preview["issues"][0]["url"] == "https://github.com/example/project/issues/1"
    with pytest.raises(HTTPException):
        schedules.create(schedules.Schedule(**PLAN, connectorId=key), OWNER)
    schedules.create(schedules.Schedule(**PLAN, projectId=project, connectorId=key), OWNER)
    monkeypatch.setenv("CORTEX_CONNECTOR_KEY", Fernet.generate_key().decode())
    assert client.post(item + "/preview").status_code == 400
    api.dependency_overrides[connectors.owner] = lambda: "bob"
    assert client.get(ROOT).json() == []
    assert client.post(item + "/preview").status_code == 404
    assert client.delete(item).status_code == 404
    assert client.post(ROOT + "/github", json=dict(repository=REPO, projectId=project)).status_code == 404
    api.dependency_overrides.clear()
    assert client.get(ROOT).status_code == 401


def test_bad_inputs_never_contact_provider(app, monkeypatch):
    _, client, calls = app
    for repo in ("../secret", "a/..", "https://example.com", "a/b?x=y", "a/b/c"):
        response = client.post(ROOT + "/github", json=dict(repository=repo, token=TOKEN))
        assert response.status_code == 422 and TOKEN not in response.text
    monkeypatch.delenv("CORTEX_CONNECTOR_KEY")
    assert client.post(ROOT + "/github", json=dict(repository=REPO, token=TOKEN)).status_code == 400
    assert calls == []
    assert client.post(ROOT + "/github", json=dict(repository=REPO)).status_code == 200
    assert calls[0][1] is None


def execute(queued):
    snapshots = []

    async def source(thread, run, body):
        snapshots.append(runs.connected_data())
        yield runs.event(dict(type="RUN_FINISHED"))

    async def run():
        runs.dispatch(queued, source, fresh=True)
        await runs.active["alice", queued[0][1]["threadId"]].worker

    asyncio.run(run())
    return snapshots


def test_run_and_revoke_queued(app):
    _, client, calls = app
    key = connect(client)
    plan = schedules.create(schedules.Schedule(**PLAN, connectorId=key), OWNER)["id"]
    assert schedules.listing(OWNER)[0]["repository"] == REPO
    schedules.control(plan, "run", OWNER)
    queued = schedules.claim_due()
    assert TOKEN not in json.dumps(queued)
    assert execute(queued)[0]["updated"] == 2
    record = task_store.history("alice")[0]
    assert record["source"]["repository"] == REPO
    assert record["source"]["issueNumbers"] == [1, 3]
    assert "private title" not in json.dumps(record)
    schedules.control(plan, "run", OWNER)
    schedules.claim_due()
    assert client.delete(ROOT + "/" + key).json() == {"paused": 1}
    assert not schedules.listing(OWNER)[0]["enabled"]
    assert schedules.listing(OWNER)[0]["repository"] is None
    for action in ("resume", "run"):
        with pytest.raises(HTTPException):
            schedules.control(plan, action, OWNER)
    calls.clear()
    assert not execute(task_store.initialize())
    assert not calls
    failed = next(r for r in task_store.history("alice", True) if r["status"] == "failed")
    assert "撤销" in failed["timeline"][-1]["label"] and not failed.get("canRetry")


def test_revoke_during_pagination(app, monkeypatch):
    _, client, _ = app
    key = connect(client)
    pages = []

    async def interrupt(*args):
        pages.append(args[-1])
        connectors.revoke(key, "alice")
        return [], True

    monkeypatch.setattr(github_issues, "page", interrupt)
    with pytest.raises(connectors.SourceError, match="撤销"):
        asyncio.run(connectors.read("alice", key, None))
    assert pages == [1]


def test_github_transport():
    def respond(request):
        assert request.method == "GET" and request.url.host == "api.github.com"
        assert request.url.path == "/repos/example/project/issues"
        assert request.url.params["state"] == "all"
        return httpx.Response(302, headers={"Location": "https://example.org/"})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(connectors.SourceError):
                await github_issues.page(client, REPO, "2026-01-01T00:00:00Z", 1)
    asyncio.run(check())


def test_coverage_and_limit(app, monkeypatch):
    _, client, _ = app
    key = connect(client)

    async def many(client, repo, since, number):
        return [dict(number=i, title="x" * 200, created_at=since, updated_at=since,
                     state="open", closed_at=None) for i in range((number - 1) * 100 + 1, number * 100 + 1)], True

    monkeypatch.setattr(github_issues, "page", many)
    snapshot = client.post(ROOT + "/" + key + "/preview").json()
    assert snapshot["updated"] == 500 and snapshot["incomplete"]
    assert len(snapshot["issues"]) == 50
    assert len(snapshot["issues"][0]["title"]) == 160


def test_provider_denies_access_before_model(app, monkeypatch):
    _, client, _ = app
    key = connect(client)
    plan = schedules.create(schedules.Schedule(**PLAN, connectorId=key), OWNER)["id"]
    schedules.control(plan, "run", OWNER)

    async def denied(*args):
        raise connectors.SourceError("无法访问仓库")

    monkeypatch.setattr(github_issues, "page", denied)
    assert not execute(schedules.claim_due())
    record = task_store.history("alice", True)[0]
    assert record["status"] == "failed" and "无法访问仓库" in record["timeline"][-1]["label"]
    assert TOKEN not in json.dumps(record)


def test_table_fresh_reads_project_authorization_and_provenance(app, monkeypatch):
    from cortex import online_table

    api, client, _ = app
    project = projects.save("alice", "项目", "")["id"]
    calls = []

    async def download(url, token):
        assert str(url) == "https://example.com/table?page=1"
        assert token == TOKEN
        calls.append(True)
        return json.dumps({"data": [{"label": "private-cell", "value": len(calls)}]}).encode()

    monkeypatch.setattr(online_table, "download", download)
    payload = dict(name="销售", projectId=project, token=TOKEN, url="https://example.com/table?page=1",
                   kind="json", path="data")
    result = client.post(ROOT + "/table", json=payload)
    assert result.status_code == 200 and TOKEN not in result.text
    key = result.json()["id"]
    assert result.json()["preview"]["rows"] == [["private-cell", "1"]]
    assert client.post(ROOT + "/" + key + "/preview").json()["rows"][0][1] == "2"
    assert client.get(ROOT).json()[0]["kind"] == "json"
    with task_store.connection() as db:
        secret, settings = db.execute("SELECT secret,dataset FROM connectors").fetchone()
        assert TOKEN.encode() not in secret and TOKEN not in settings
    with pytest.raises(HTTPException):
        schedules.create(schedules.Schedule(**PLAN, connectorId=key), OWNER)
    plan = schedules.create(schedules.Schedule(**PLAN, connectorId=key, projectId=project), OWNER)
    assert plan["connectorKind"] == "json" and plan["connectorName"] == "销售"
    schedules.control(plan["id"], "run", OWNER)
    queued = schedules.claim_due()
    assert TOKEN not in json.dumps(queued) and "private-cell" not in json.dumps(queued)
    assert execute(queued)[0]["columns"][1]["sum"] == "3"
    record = task_store.history("alice")[0]
    assert record["source"]["url"] == "https://example.com/table"
    assert record["source"]["columnCount"] == 2
    assert "private-cell" not in json.dumps(record) and "rows" not in record["source"]
    api.dependency_overrides[connectors.owner] = lambda: "bob"
    assert client.post(ROOT + "/" + key + "/preview").status_code == 404
    assert client.post(ROOT + "/table", json=payload).status_code == 404
    connectors.revoke(key, "alice")
    assert not schedules.listing(OWNER)[0]["enabled"]
    assert len(calls) == 3


def test_watch_ignores_poll_time_and_notifies_only_on_material_change(app, monkeypatch):
    _, client, _ = app
    key = connect(client)
    item = schedules.create(schedules.Schedule(**(PLAN | dict(frequency="change", connectorId=key))), OWNER)
    events = iter(["A", "A", "B"])

    async def source(*args):
        import time
        return dict(issues=[{"number": 1, "title": next(events)}], fetchedAt=time.time_ns(), since=time.time_ns())

    monkeypatch.setattr(connectors, "read", source)
    assert not asyncio.run(schedules.claim_changes())
    schedules.control(item["id"], "run", OWNER)
    assert not asyncio.run(schedules.claim_changes())
    schedules.control(item["id"], "run", OWNER)
    queued = asyncio.run(schedules.claim_changes())

    async def worker(*args):
        yield runs.event({"type": "RUN_FINISHED"})

    async def execute():
        async def snapshot(*args):
            return dict(issues=[], repository="example/project", updated=0)
        monkeypatch.setattr(connectors, "read", snapshot)
        runs.dispatch(queued, worker, fresh=True)
        await runs.active["alice", queued[0][1]["threadId"]].worker

    asyncio.run(execute())
    assert task_store.history("alice", True)[0]["trigger"] == "内容更新"
    assert client.delete(ROOT + "/" + key).json()["paused"] == 1
    assert not schedules.listing(OWNER)[0]["enabled"]
