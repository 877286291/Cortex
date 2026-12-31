"""Observable delivery, recovery and acceptance outcomes of complete agent turns."""
import json

from langchain_core.messages import AIMessage

from test_deep_research import A, ONE, answer, finding, network, report
from test_turn_check import call, invoke, isolated


def test_research_rewrite_cannot_change_a_fact_behind_a_valid_link(monkeypatch, network, tmp_path):
    md = {}
    invoke(monkeypatch, [
        report(finding((1, ONE))), answer(reject=[]),
        call("write", path="result.md", content=f"每天十一点开放。[公告]({A})"),
        answer(issues=["开放时间与证据不一致"]), AIMessage(content="无法确认完成。")],
        f"/deep-research 只参考 {A} 核实开门时间，写入 result.md", metadata=md)
    assert not (tmp_path / "tester/result.md").exists()
    assert md["acceptance"]["status"] == "incomplete"


def test_only_some_questions_verified_is_partial(monkeypatch, network):
    data = json.loads(report(finding((1, ONE))).content)
    data["gaps"] = "票价没有找到证据。"
    md = {}
    text, _ = invoke(monkeypatch, [answer(**data), answer(reject=[])],
                     f"/deep-research 只参考 {A} 核实开门时间和票价。", metadata=md)
    assert "九点" in text and "票价" in text
    assert md["acceptance"]["status"] == "incomplete"
    assert md["acceptance"]["outcome"] == "partial"


def test_failed_research_stays_unverified_in_history_notice_and_replay(monkeypatch, network, tmp_path):
    from cortex import background_runs, config, stores, task_store
    from cortex.agui_replay import _assistant_turn_frames
    from test_deep_research import X

    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    task_store.initialize()
    md = {}
    question = f"/deep-research 只参考 {X} 核实票价。"
    invoke(monkeypatch, [AIMessage(content="无法确认")], question, metadata=md)
    job = background_runs.Run("tester", "guard", "run", "test")
    task_store.enqueue("tester", job.summary(), {"body": {"messages": [{"role": "user", "content": question}]}})
    job.publish(background_runs.event(dict(type="RUN_FINISHED", metadata=md)))
    job.ended = job.started + 100
    task_store.save("tester", job.summary())
    notice, = task_store.history("tester", unread=True)
    assert notice["status"] == "unverified" and notice["canRetry"]
    replay = _assistant_turn_frames("answer", stores.thread_turns("tester", "guard")[-1])
    assert replay[-1]["metadata"]["acceptance"]["outcome"] == "unverified"


def test_incomplete_plan_is_corrected_before_first_archive(monkeypatch, tmp_path):
    md, results = {}, []
    good = "A 成本低。B 存在断供风险。第一周试点，第二周推广。"
    invoke(monkeypatch, [
        call("write", path="plan.md", content="A 成本低。"),
        answer(issues=["遗漏方案 B 的风险和实施时间表"]),
        call("write", path="plan.md", content=good), answer(issues=[]),
        AIMessage(content="已写入 plan.md。")],
        "写入 plan.md，验收标准：\n1. 总结方案 A 的优势\n2. 说明方案 B 的风险\n3. 给出实施时间表",
        metadata=md, results=results)
    assert (tmp_path / "tester/plan.md").read_text() == good
    assert "遗漏" in results[0] and json.loads(results[1])["version"] == 1
    assert md["acceptance"]["corrections"] == ["content"]
    assert md["acceptance"]["status"] == "checked"


def test_two_different_mistakes_lead_to_two_verified_corrections(monkeypatch):
    md = {}
    text, retry = invoke(monkeypatch, [
        AIMessage(content='{"name":"A"}'), AIMessage(content='{"name":"A","price":"3"}'),
        AIMessage(content='{"name":"A","price":3}')],
        "仅返回 JSON，必填字段 name 和 price，price 必须为数字。名称为 A，单价为 3。", metadata=md)
    assert retry and json.loads(text) == {"name": "A", "price": 3}
    assert md["acceptance"]["repairRounds"] == 2


def test_replan_uses_authorized_alternative_and_preserves_completed_steps(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir()
    (root / "a.txt").write_text("青禾")
    (root / "backup.txt").write_text("九点")
    md, updates = {}, []
    invoke(monkeypatch, [
        call("read", path="a.txt"), call("read", path="current.txt"),
        call("write", path="result.txt", content="青禾九点"), AIMessage(content="已写入")],
        "读取 a.txt 和 current.txt，若 current.txt 不存在则改读 backup.txt，合并写入 result.txt。",
        metadata=md, updates=updates)
    assert (root / "result.txt").read_text() == "青禾九点"
    plan = md["executionPlan"]
    assert any("backup.txt" in step["text"] for step in plan["steps"])
    assert all(s["status"] == "done" for s in plan["steps"])
    assert all(u["todos"][0]["status"] == "done" for u in updates[1:])
    assert md["acceptance"]["status"] == "checked"


def test_research_replans_for_missing_dimension_and_keeps_results(monkeypatch, network):
    from test_deep_research import B
    from cortex.tools import search_pro
    calls, pages = network
    pages[B] = "青禾展馆门票价格为40元。"

    async def search(query):
        calls.append(query)
        return [{"url": B if query == "青禾 票价" else A}]

    monkeypatch.setattr(search_pro, "_search", search)
    md = {}
    text, _ = invoke(monkeypatch, [
        answer(query="青禾 开门"), answer(query="青禾 公告"),
        report(finding((1, ONE))), answer(reject=[], missing=["票价"]),
        answer(query="青禾 票价"), report(finding((2, pages[B]), claim="门票40元。")),
        answer(reject=[], missing=[])], "/deep-research 青禾展馆开门时间及票价", metadata=md)
    assert "九点" in text and "40元" in text and calls.count(A) == 1
    assert md["research"]["rounds"] == 3 and md["acceptance"]["outcome"] == "completed"


def test_report_replan_only_reopens_failed_content(monkeypatch, tmp_path):
    root = tmp_path / "tester"
    root.mkdir()
    (root / "notes.txt").write_text("计划5月上线，预算3万元。")
    md, updates = {}, []
    invoke(monkeypatch, [
        call("read", path="notes.txt"),
        call("write", path="report.md", content="5月上线。"), answer(issues=["缺少预算"]),
        call("write", path="report.md", content="5月上线，预算3万元。"), answer(issues=[]),
        AIMessage(content="已写入报告。")],
        "读取 notes.txt，写入 report.md，验收条件：\n1. 上线时间\n2. 预算",
        metadata=md, updates=updates)
    plan = md["executionPlan"]
    assert any(a["action"] == "content" for a in plan["adjustments"])
    assert len([s for s in plan["steps"] if s["action"] == "requirement"]) == 2
    assert all(s["status"] == "done" for s in plan["steps"])
    assert any(any("修正" in s["text"] and s["status"] == "in_progress" for s in u["todos"]) for u in updates)


def test_savings_cannot_silently_become_annual(monkeypatch, tmp_path):
    md = {}
    invoke(monkeypatch, [
        call("write", path="report.md", content="预计每年节省 20 万元。"),
        call("write", path="report.md", content="预计节省 20 万元。"),
        answer(issues=[]), AIMessage(content="已完成。")],
        "写入 report.md，报告内容为预计节省20万元。", metadata=md)
    assert (tmp_path / "tester/report.md").read_text() == "预计节省 20 万元。"
    assert md["acceptance"]["repairRounds"] == 1


def test_repair_can_handle_broken_json_after_missing_field(monkeypatch):
    md = {}
    text, _ = invoke(monkeypatch, [
        AIMessage(content='{"name":"A"}'), AIMessage(content='{"name":"A","price":'),
        AIMessage(content='{"name":"A","price":3}')],
        "仅返回 JSON，必填字段 name 和 price，price 必须为数字。名称为 A，单价为 3。", metadata=md)
    assert json.loads(text) == {"name": "A", "price": 3}
    assert md["acceptance"]["repairRounds"] == 2
