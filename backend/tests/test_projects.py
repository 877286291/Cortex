import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cortex import agui_bridge, artifact_routes, config, files, identity, project_routes, projects, stores, task_store
from cortex.agents.prompts import build_prompt
from cortex.workspace import routes


@pytest.fixture
def client(tmp_path, monkeypatch):
    for name in ("PROJECT_DB", "WORKSPACE_BASE", "ARTIFACT_DB", "TASK_DB"):
        monkeypatch.setattr(config, name, tmp_path / name)
    monkeypatch.setattr(config, "EMBED_URL", "")
    task_store.initialize()
    app = FastAPI()

    async def resolve(request):
        uid = request.headers.get("x-user", "alice")
        return uid, uid, True

    for module in (project_routes, artifact_routes, routes, agui_bridge):
        monkeypatch.setattr(module, "resolve_identity", resolve)
        app.include_router(module.router)
    with TestClient(app) as session:
        yield session


def test_private_project(client):
    key = client.post("/agent/projects", json={"name": "Research"}).json()["id"]
    path = "/agent/projects/" + key
    thread = client.post(path + "/threads").json()["id"]
    client.headers["x-user"] = "bob"
    assert client.get("/agent/projects").json() == []
    for url in (path, f"/workspace/{key}/tree", "/agent/artifacts?project=" + key):
        assert client.get(url).status_code == 404
    assert client.post(path + "/threads").status_code == 404
    assert client.delete("/workspace/me/threads/" + thread).status_code == 404
    for method in ("agent/run", "agent/connect"):
        body = {"method": method, "body": {"threadId": thread}}
        assert client.post("/copilotkit", json=body).status_code == 404


def test_shared_context_and_cleanup(client):
    a, b = [projects.save("alice", name, "Use short sentences")["id"] for name in ("A", "B")]
    first, second = [projects.new_thread("alice", a) for _ in range(2)]
    for owner in (a, b, "alice"):
        files.write_text_file(owner, "report.md", owner)
    stores.save_fact(a, "color", "blue")
    stores.record_conversation(a, first, "collect samples", "done")
    identity.set_identity("alice", "Alice", True)
    try:
        identity.set_project(projects.for_thread("alice", second, "Review"))
        assert identity.workspace_id() == a
        assert "Use short sentences" in build_prompt()
        assert stores.thread_turns(identity.workspace_id(), first)
    finally:
        identity.set_identity("alice", "Alice", True)
    assert identity.workspace_id() == "alice"
    for key in (a, b):
        versions = client.get("/agent/artifacts?project=" + key).json()["versions"]
        assert len(versions) == 1
        assert client.get(f"/workspace/{key}/file?path=report.md").json()["content"] == key
    assert not client.get("/agent/projects/" + b).json()["facts"]
    assert client.delete("/workspace/me/threads").status_code == 200
    path = "/agent/projects/" + a
    project = client.get(path).json()
    assert len(project["threads"]) == 2
    assert project["facts"][0]["value"] == "blue"
    assert stores.thread_turns(a, first)
    assert client.delete("/workspace/me/threads/" + first).status_code == 200
    assert not stores.thread_turns(a, first)
    assert [t["id"] for t in client.get(path).json()["threads"]] == [second]
    for archived in (True, False):
        assert client.put(path, json={"name": "A", "archived": archived}).json()["archived"] == archived


def test_run_uses_project_workspace(client, monkeypatch):
    key = projects.save("alice", "Research", "Write in French")["id"]
    tid = projects.new_thread("alice", key)

    async def agent(thread, run, body):
        yield agui_bridge.frame({"type": "RUN_STARTED"})
        files.write_text_file(identity.workspace_id(), "result.md", identity.user_id())
        yield agui_bridge.frame({"type": "RUN_FINISHED"})

    monkeypatch.setattr(agui_bridge, "run_agent", agent)
    body = {"threadId": tid, "runId": "sample", "messages": [{"role": "user", "content": "Draft"}]}
    response = client.post("/copilotkit", json={"method": "agent/run", "body": body})
    assert "RUN_FINISHED" in response.text
    assert (files.workspace_root(key) / "result.md").read_text() == "alice"
    assert not (files.workspace_root("alice") / "result.md").exists()
    assert projects.get("alice", key)["threads"][0]["title"] == "Draft"


def test_project_knowledge_lifecycle(client):
    import asyncio
    from cortex.tools import project_search

    a, b = [projects.save("alice", name, "")["id"] for name in ("a", "b")]
    path = "uploads/产品 计划.md"
    source = {"path": path}
    files.write_text_file(a, path, "交付时间为五月。")
    url = f"/agent/projects/{a}/knowledge"
    assert path in client.get(url).json()["candidates"]
    assert client.post(url, json=source).json()["count"] == 1
    search = {"query": "交付时间"}
    hit = client.post(url + "/search", json=search).json()["hits"][0]
    assert hit["location"] == "片段 1"
    assert client.get(hit["url"]).content.decode() == hit["text"]
    assert not client.post(f"/agent/projects/{b}/knowledge/search", json=search).json()["hits"]
    identity.set_project(projects.get("alice", a))
    try:
        assert asyncio.run(project_search.ainvoke(search))["hits"][0] == hit
    finally:
        identity.set_project(None)
    assert "error" in asyncio.run(project_search.ainvoke(search))
    foreign = {"x-user": "bob"}
    assert client.get(url, headers=foreign).status_code == 404
    assert client.post(url + "/search", headers=foreign, json=search).status_code == 404
    assert client.request("DELETE", url, headers=foreign, json=source).status_code == 404
    files.write_text_file(a, path, "新内容")
    assert client.get(url).json()["documents"][0]["stale"]
    assert not client.post(url + "/search", json=search).json()["hits"]
    assert client.post(url, json=source).is_success
    assert client.request("DELETE", url, json=source).is_success
    assert path in client.get(url).json()["candidates"]


def test_knowledge_formats_and_invalid_paths(client):
    from docx import Document
    from cortex import knowledge
    key = projects.save("alice", "research", "")["id"]
    root = files.workspace_root(key)
    root.mkdir(parents=True, exist_ok=True)
    doc = Document()
    doc.add_paragraph("Roadmap")
    doc.add_table(1, 1).cell(0, 0).text = "里程碑"
    doc.save(root / "a.docx")
    knowledge.index(key, "a.docx")
    assert knowledge.search(key, "里程碑")["hits"]
    (root / "broken.pdf").write_bytes(b"bad")
    (root / "link.docx").symlink_to(root / "a.docx")
    for path in ("../a.txt", "USER.md", ".skills/help.md", "broken.pdf", "link.docx"):
        with pytest.raises(knowledge.KnowledgeError):
            knowledge.index(key, path)
    (root / "a.docx").unlink()
    assert knowledge.listing(key)["documents"][0]["missing"]
    assert not knowledge.search(key, "roadmap")["hits"]


def test_semantic_search_and_fallback(client, monkeypatch):
    from cortex import knowledge
    import httpx
    monkeypatch.setattr(config, "EMBED_URL", "https://example.invalid/embeddings")
    monkeypatch.setattr(config, "EMBED_MODEL", "test")

    def embed(self, url, json):
        if json["input"] == ["automobile"]:
            raise httpx.ConnectError("offline")
        return httpx.Response(200, request=httpx.Request("POST", url),
                              json={"data": [{"index": 0, "embedding": [3, 4]}]})

    monkeypatch.setattr(httpx.Client, "post", embed)
    key = projects.save("alice", "vehicles", "")["id"]
    files.write_text_file(key, "car.txt", "An automobile")
    knowledge.index(key, "car.txt")
    assert knowledge.search(key, "汽车")["hits"]
    result = knowledge.search(key, "automobile")
    assert result["degraded"] and result["hits"]


def test_pdf_page_citation(client):
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
    from cortex import knowledge

    key = projects.save("alice", "pdf", "")["id"]
    root = files.workspace_root(key)
    root.mkdir(parents=True, exist_ok=True)
    writer = PdfWriter()
    writer.add_blank_page(width=300, height=300)
    page = writer.add_blank_page(width=300, height=300)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                             NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    page["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F1"): font})
    content = DecodedStreamObject()
    content.set_data(b"BT /F1 12 Tf 10 100 Td (Delivery date) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(content)
    writer.write(str(root / "plan.pdf"))
    knowledge.index(key, "plan.pdf")
    assert knowledge.search(key, "Delivery")["hits"][0]["location"] == "第 2 页 · 片段 1"


def test_workspace_restart_keeps_unchanged_sources_searchable(client, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from cortex import knowledge, workspace_sandbox as ws

    project = projects.save("alice", "Research", "")["id"]
    files.write_text_file(project, "report.md", "weekly")
    knowledge.index(project, "report.md")
    # Simulate the first container check in a new worker, with real file preparation.
    monkeypatch.setattr(ws, "_docker", AsyncMock(return_value={"exit": 0, "stdout": "true"}))
    monkeypatch.setattr(ws, "_rebuild_if_stale", AsyncMock(return_value=False))
    monkeypatch.setattr(ws, "_migrate_workspace_user", AsyncMock())
    asyncio.run(ws.ensure_workspace(project))

    assert not knowledge.listing(project)["documents"][0]["stale"]
    assert knowledge.search(project, "weekly")["hits"][0]["text"] == "weekly"


def test_metadata_only_change_keeps_index_but_same_size_edit_invalidates_it(client):
    import os
    from cortex import knowledge

    project = projects.save("alice", "Research", "")["id"]
    files.write_text_file(project, "report.md", "weekly")
    path = files.workspace_root(project) / "report.md"
    knowledge.index(project, "report.md")
    before = path.stat()
    path.chmod(0o640)
    assert len(knowledge.search(project, "weekly")["hits"]) == 1
    path.write_text("edited")
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert not knowledge.search(project, "weekly")["hits"]
    assert knowledge.listing(project)["documents"][0]["stale"]


def test_cited_context_is_current_and_scoped(client):
    from cortex import knowledge
    key = projects.save("alice", "planning", "")["id"]
    other = projects.save("alice", "other", "")["id"]
    root = files.workspace_root(key)
    root.mkdir(parents=True, exist_ok=True)
    source = root / "plans.md"
    source.write_text("收到通知后七日内确认")
    knowledge.index(key, source.name)
    url = knowledge.search(key, "通知")["hits"][0]["url"]
    answer = f"[政策]({url})"
    assert knowledge.cited_context(key, answer) == {url: source.read_text()}
    assert knowledge.cited_context(other, answer) == {}
    assert knowledge.cited_context(key, "no reference") == {}
    source.write_text("收到通知后当日确认")
    assert knowledge.cited_context(key, answer) == {}


def test_project_coverage_requires_current_complete_index_and_no_result_limit(client, monkeypatch):
    from cortex import knowledge
    project = projects.save("alice", "Coverage", "")["id"]
    for name, text in [("active.md", "报销额度 45 元"), ("old.txt", "报销额度 23 元")]:
        files.write_text_file(project, name, text)
        knowledge.index(project, name)
    assert knowledge.search(project, "报销")["allIndexedText"]
    assert not knowledge.search(project, "45").get("allIndexedText")
    assert not knowledge.search(project, "报销", limit=1).get("allIndexedText")
    files.write_text_file(project, "old.txt", "报销额度 32 元")
    assert not knowledge.search(project, "报销").get("allIndexedText")
    files.write_text_file(project, "old.txt", "报销额度 " * 300)
    knowledge.index(project, "old.txt")
    assert not knowledge.search(project, "报销").get("allIndexedText")


def test_opt_in_refresh_and_removal(client):
    from cortex import knowledge
    key = projects.save("alice", "sync", "")["id"]
    url = f"/agent/projects/{key}/knowledge/sync"
    path = "notes.md"
    body = {"path": path, "enabled": True}
    files.write_text_file(key, path, "old")
    knowledge.index(key, path)
    assert client.put(url, json=body, headers={"x-user": "bob"}).status_code == 404
    assert client.put(url, json=body).is_success
    files.write_text_file(key, path, "new")
    assert knowledge.search(key, "new")["hits"]
    assert not knowledge.search(key, "old")["hits"]
    assert knowledge.listing(key)["documents"][0]["autoSync"]
    files.write_text_file(key, path, "")
    assert knowledge.search(key, "new")["syncFailed"] == [path]
    knowledge.remove(key, path)
    files.write_text_file(key, path, "again")
    knowledge.index(key, path)
    assert not knowledge.listing(key)["documents"][0]["autoSync"]


def test_ocr_only_on_scanned_pages(monkeypatch):
    from cortex import knowledge
    import io
    import subprocess
    from PIL import Image
    from types import SimpleNamespace
    stream = io.BytesIO()
    Image.new("RGB", (100, 100), "white").save(stream, "PDF")
    monkeypatch.setattr(subprocess, "run", lambda *a, **kw: SimpleNamespace(stdout=b'{"1":"Sales 46"}'))
    assert knowledge._chunks(stream.getvalue(), ".pdf")[0]["text"] == "Sales 46"


@pytest.mark.parametrize("access", ["standard", "review", "readonly", "files"])
def test_project_agent_settings(client, access):
    from cortex.tools import coordinator_tools
    settings = dict(role="独立审阅员", language="English", model=config.DEFAULT_MODEL,
                    thinking="off", access=access, skills=False)
    project = client.post("/agent/projects", json={"name": "A", "settings": settings}).json()
    path = "/agent/projects/" + project["id"]
    assert project["settings"] == settings
    assert client.put(path, json={"name": "X"}, headers={"x-user": "bob"}).status_code == 404
    assert client.put(path, json={"name": "B", "archived": True}).json()["settings"] == settings
    assert client.put(path, json={"name": "A", "settings": {"model": "missing"}}).status_code == 400
    assert client.put(path, json={"name": "A", "settings": {"access": "invalid"}}).status_code == 422
    thread = projects.new_thread("alice", project["id"])
    identity.set_project(projects.for_thread("alice", thread))
    try:
        policy = identity.agent_settings()
        body = projects.apply_settings(dict(autoApprove=True, enableThinking=True), policy)
        assert body["autoApprove"] is (access == "standard")
        assert body["enableThinking"] is False and body["model"] == config.DEFAULT_MODEL
        assert "独立审阅员" in build_prompt() and "English" in build_prompt()
        names = {tool.name for tool in coordinator_tools()}
        assert not names.intersection({"get_skill", "save_skill", "researchTask", "subtasks"})
        assert "read" in names and "project_search" in names
        assert ("write" in names) is (access != "readonly")
        assert ("exec" in names) is (access in {"review", "standard"})
        if access == "files":
            assert not names.intersection({"webSearch", "fetchWeb", "browser"})
        if access == "readonly":
            assert not names.intersection({"edit", "userMemory", "todo", "browser"})
    finally:
        identity.set_project(None)
    assert "exec" in {tool.name for tool in coordinator_tools()}


def test_project_forces_command_review_even_if_disabled_by_default(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from cortex import approval
    from cortex.tools import exec_tool

    monkeypatch.setattr(config, "APPROVAL_TOOLS", set())
    execute = AsyncMock()
    monkeypatch.setattr(exec_tool, "exec_in_workspace", execute)
    monkeypatch.setattr(approval, "wait_decision", AsyncMock(return_value=False))
    identity.set_project({"id": "test", "settings": {"access": "review"}})
    identity.set_auto_approve(True)
    try:
        assert approval.requires_review("exec")
        result = asyncio.run(exec_tool.exec.coroutine(command="touch denied.txt"))
        assert result["rejected"]
        execute.assert_not_awaited()
    finally:
        identity.set_auto_approve(False)
        identity.set_project(None)


def test_excel_knowledge_only_visible_sheets_and_keeps_row_number(client):
    from openpyxl import Workbook
    from cortex import knowledge
    key = projects.save("alice", "sales", "")["id"]
    root = files.workspace_root(key)
    root.mkdir(parents=True, exist_ok=True)
    wb = Workbook()
    wb.active.title = "华南"
    wb.active.append(["项目", "预算"])
    wb.active.append(["南海计划", "100"])
    hidden = wb.create_sheet("Hidden")
    hidden.append(["privatevalue"])
    hidden.sheet_state = "hidden"
    wb.save(root / "sales.xlsx")
    assert "sales.xlsx" in knowledge.listing(key)["candidates"]
    knowledge.index(key, "sales.xlsx")
    hit = knowledge.search(key, "南海计划")["hits"][0]
    assert "工作表 华南" in hit["location"] and "第 2 行" in hit["text"]
    assert not knowledge.search(key, "privatevalue")["hits"]
    wb.active.append(["=2+2"])
    wb.save(root / "sales.xlsx")
    with pytest.raises(knowledge.KnowledgeError, match="公式"):
        knowledge.index(key, "sales.xlsx")
    assert not knowledge.search(key, "南海计划")["hits"]


def test_project_search_can_restrict_source_and_show_neighboring_evidence(client):
    from cortex import knowledge
    key = projects.save("alice", "legal", "")["id"]
    for path in ("a.md", "b.md"):
        files.write_text_file(key, path, ("通知 " * 700) + "期限结束")
        knowledge.index(key, path)
    result = knowledge.search(key, "通知", limit=2)
    assert {hit["path"] for hit in result["hits"]} == {"a.md", "b.md"}
    only = knowledge.search(key, "期限结束", source="b.md", context=True)
    assert only["hits"][0]["path"] == "b.md"
    assert only["hits"][0]["neighbors"] and not only.get("allIndexedText")
    with pytest.raises(knowledge.KnowledgeError):
        knowledge.search(key, "通知", source="../a.md")
