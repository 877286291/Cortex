import asyncio
from datetime import datetime

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from cortex import approval, artifacts, background_runs as runs, config, files, identity, projects, schedules, task_store


def ms(value):
    return int(datetime.fromisoformat(value + "+00:00").timestamp() * 1000)


base = dict(name="晨报", prompt="/report 汇总", frequency="daily", at="09:00", timezone="Asia/Shanghai")
alice = ("alice", "Alice", True)


@pytest.fixture
def clock(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "ARTIFACT_DB", tmp_path / "artifacts.db")
    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    monkeypatch.setattr(config, "PROJECT_DB", tmp_path / "projects.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    task_store.initialize()
    now = [ms("2026-03-06T00:00")]
    monkeypatch.setattr(schedules, "now_ms", lambda: now[0])
    return now


def test_calendar():
    def due(start, **changes):
        return schedules.next_at(schedules.Schedule(**(base | changes)), ms(start))
    assert due("2026-03-06T01:00", frequency="weekdays") == ms("2026-03-09T01:00")
    assert due("2026-03-06T01:00", frequency="weekly", dayOfWeek=4) == ms("2026-03-13T01:00")
    assert due("2026-03-08T05:00", timezone="America/New_York", at="02:30") == ms("2026-03-09T06:30")
    assert due("2026-11-01T05:30", timezone="America/New_York", at="01:30") == ms("2026-11-02T06:30")
    with pytest.raises(HTTPException):
        due("2026-03-08T05:00", timezone="America/New_York", at="02:30", frequency="once", date="2026-03-08")
    with pytest.raises(HTTPException):
        due("2026-03-06T01:00", timezone="../invalid")


def test_api_isolation_and_pause(clock):
    app = FastAPI()
    app.include_router(schedules.router)
    client = TestClient(app)
    url = "/agent/schedules"
    assert client.get(url).status_code == 401
    app.dependency_overrides[schedules.owner] = lambda: alice
    assert client.post(url, json=base | dict(frequency="once", date="2026-03-01")).status_code == 422
    assert client.post(url, json=base | dict(autoApprove=True)).status_code == 422
    key = client.post(url, json=base).json()["id"]
    path = url + "/" + key
    assert client.post(path + "/pause").json()["nextAt"] is None
    clock[0] = ms("2026-03-09T02:00")
    assert schedules.claim_due() == []
    assert not client.put(path, json=base | dict(name="新版")).json()["enabled"]
    assert client.post(path + "/resume").json()["nextAt"] == ms("2026-03-10T01:00")
    app.dependency_overrides[schedules.owner] = lambda: ("bob", "Bob", True)
    assert client.get(url).json() == []
    assert client.post(path + "/run").status_code == 404
    assert client.put(path, json=base).status_code == 404
    assert client.delete(path).status_code == 404
    project = projects.save("alice", "项目", "")
    assert client.post(url, json=base | dict(projectId=project["id"])).status_code == 404


def test_catch_up_and_restart(clock):
    key = schedules.create(schedules.Schedule(**base), alice)["id"]
    clock[0] = ms("2026-03-10T02:00")
    queued = schedules.claim_due()
    assert len(queued) == 1
    assert schedules.listing(alice)[0]["nextAt"] == ms("2026-03-11T01:00")
    assert task_store.initialize() == queued
    clock[0] = ms("2026-03-11T02:00")
    assert not schedules.claim_due()
    with pytest.raises(HTTPException):
        schedules.control(key, "run", alice)
    summary = queued[0][1]
    task_store.save("alice", summary | dict(status="running"))
    assert not task_store.initialize()
    assert task_store.history("alice", True)[0]["status"] == "interrupted"
    assert len(schedules.claim_due()) == 1


def test_project_dispatch_manual_and_once(clock):
    project = projects.save("alice", "项目", "")
    spec = schedules.Schedule(**(base | dict(frequency="once", date="2026-03-06", projectId=project["id"])))
    key = schedules.create(spec, alice)["id"]
    schedules.control(key, "run", alice)
    seen = []

    async def source(thread, run, body):
        seen.append((identity.user_id(), identity.workspace_id(), body["autoApprove"], body["messages"][0]["content"]))
        yield runs.event(dict(type="RUN_ERROR", message="测试失败"))

    async def execute():
        queued = schedules.claim_due()
        assert len(queued) == 1
        runs.dispatch(queued, source, fresh=True)
        await runs.active["alice", queued[0][1]["threadId"]].worker

    asyncio.run(execute())
    assert schedules.listing(alice)[0]["nextAt"] == ms("2026-03-06T01:00")
    clock[0] = ms("2026-03-06T01:00")
    asyncio.run(execute())
    assert not schedules.claim_due()
    assert schedules.listing(alice)[0]["nextAt"] is None
    assert seen == [("alice", project["id"], False, spec.prompt)] * 2
    assert len(projects.get("alice", project["id"])["threads"]) == 2
    schedules.remove(key, alice)
    records = task_store.history("alice", True)
    assert len(records) == 2
    assert all(r["scheduleId"] == key and r["status"] == "failed" and r["canRetry"] for r in records)


def test_unattended_writes_and_commands(clock, monkeypatch):
    monkeypatch.setattr(config, "APPROVAL_TOOLS", set())
    monkeypatch.setattr(identity, "scheduled", lambda: True)
    assert approval.requires_review("exec")
    files.write_text_file("alice", "report.md", "original")
    with pytest.raises(artifacts.ArchiveError):
        files.write_text_file("alice", "report.md", "replacement")
    with pytest.raises(artifacts.ArchiveError):
        files.edit_text_file("alice", "report.md", "original", "replacement")
    assert (files.workspace_root("alice") / "report.md").read_text() == "original"


def test_change_trigger_survives_restart_without_duplicate_jobs(clock):
    path = config.WORKSPACE_BASE / "alice" / "orders.csv"
    path.parent.mkdir(parents=True)
    spec = schedules.Schedule(**(base | dict(frequency="change", watchPath="orders.csv", intervalMinutes=1)))
    key = schedules.create(spec, alice)["id"]

    def poll():
        clock[0] += 60000
        assert not schedules.claim_due()
        return asyncio.run(schedules.claim_changes())

    assert not poll()
    path.write_text("first")
    [(uid, job, request)] = poll()
    assert uid == "alice" and job["trigger"] == "文件出现" and job["scheduleId"] == key
    assert not request["body"]["autoApprove"]
    assert task_store.initialize() == [(uid, job, request)]
    assert not poll()
    task_store.save(uid, job | dict(status="completed", endedAt=clock[0]))
    assert task_store.history(uid, True)[0]["trigger"] == "文件出现"
    path.write_text("first")
    assert not poll()
    schedules.control(key, "pause", alice)
    path.write_text("second")
    assert not poll()
    schedules.control(key, "resume", alice)
    [(_, job, _)] = poll()
    assert job["trigger"] == "内容更新"
    task_store.save(uid, job | dict(status="completed", endedAt=clock[0]))
    path.unlink()
    assert poll()[0][1]["trigger"] == "文件删除"


def test_monitor_cannot_follow_links_or_escape_and_obeys_event_filter(clock):
    root = config.WORKSPACE_BASE / "alice"
    root.mkdir(parents=True)
    (root / "link").symlink_to(root.parent)
    def create(path):
        return schedules.create(schedules.Schedule(**(base | dict(frequency="change", watchEvent="deleted",
                                                                  watchPath=path))), alice)
    for path in ("../outside", "/etc/hosts", ".env", "link/secret"):
        with pytest.raises((ValueError, HTTPException)):
            create(path)
    key = create("doc.txt")["id"]
    (root / "doc.txt").write_text("new")
    schedules.control(key, "run", alice)
    assert not asyncio.run(schedules.claim_changes())
    (root / "doc.txt").unlink()
    schedules.control(key, "run", alice)
    assert asyncio.run(schedules.claim_changes())[0][1]["trigger"] == "文件删除"
