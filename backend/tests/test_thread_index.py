import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from cortex import config
from cortex.workspace import routes
from cortex.workspace.thread_index import recent_threads


def test_sidebar_recovery_is_personal_and_session_bound(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)

    async def resolve(request):
        user = request.headers.get("x-user")
        return (user, user, True) if user else None

    monkeypatch.setattr(routes, "resolve_identity", resolve)
    app = FastAPI()
    app.include_router(routes.router)
    home = tmp_path / "alice"
    home.mkdir()
    lines = [
        {"threadId": "t-1", "t": 1, "role": "user", "text": "First\nquestion"},
        {"threadId": "t-1", "t": 2, "role": "assistant", "text": "First reply"},
        {"threadId": "t-2", "t": 3, "role": "user", "text": "Other"},
        {"threadId": "t-1", "t": 4, "role": "user", "text": "Follow-up"},
        {"threadId": "t-1", "t": 5, "role": "assistant", "text": "Last reply", "reasoning": "private"},
        {"threadId": "proj-1", "t": 6, "role": "user", "text": "Project"},
    ]
    (home / "conversations.jsonl").write_text("\n".join(map(json.dumps, lines)) + "\n{incomplete")
    with TestClient(app) as client:
        path = "/workspace/me/threads"
        assert client.get(path).status_code == 401
        assert client.get(path, headers={"x-user": "bob"}).json() == {"user": "bob", "threads": []}
        res = client.get(path, headers={"x-user": "alice"})
        assert "no-store" in res.headers["cache-control"]
        assert res.json() == {"user": "alice", "threads": [
            {"id": "t-1", "title": "First question", "preview": "Last reply", "updatedAt": 5},
            {"id": "t-2", "title": "Other", "preview": "", "updatedAt": 3},
        ]}


def test_recovery_caps_history_and_snippets(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    home = tmp_path / "alice"
    home.mkdir()
    with (home / "conversations.jsonl").open("w") as log:
        for i in range(210):
            for role in ["user", "assistant"]:
                print(json.dumps(dict(threadId=f"t-{i}", t=i, role=role, text="问" * 100)), file=log)
    rows = recent_threads("alice")
    assert len(rows) == 200 and rows[-1]["id"] == "t-10"
    assert rows[0]["title"] == "问" * 30 and rows[0]["preview"] == "问" * 80
    assert not recent_threads("alice", max_bytes=8)
