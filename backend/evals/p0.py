"""Opt-in live P0 regression suite. Run from backend with python3 -m evals.p0 --live."""
import argparse
import asyncio
import json
import os
import re
import tempfile
import uuid
from pathlib import Path
from unittest.mock import patch

URL = "https://fixture.gov.cn/notice"
PRICE = "https://fixture.edu.cn/tickets"
NOTICE = "青禾展馆管理处公告：2025年7月1日起，青禾展馆每天上午九点开放。"
PLAN = ("写入 plan.md，验收标准：\n1. 说明甲方案的优点是节省20万元。\n"
        "2. 说明乙方案有断供风险。\n3. 给出实施时间表，第一周试点，第二周推广。")
JSON_JOB = "仅返回 JSON，必填字段 name 和 price，price 必须为数字。名称为苹果，单价为 6。"
CASES = {
    "plan": PLAN,
    "fallback": "读取 a.txt 和 current.txt，若 current.txt 不存在则改读 backup.txt，把两份内容合并写入 result.txt。",
    "partial": f"/deep-research 只参考 {URL} 核实青禾展馆的开门时间和票价，缺项注明。",
    "unreadable": "/deep-research 只参考 https://fixture.gov.cn/missing 核实青禾展馆开门时间。",
    "replan": "/deep-research 核实青禾展馆每天的开门时间和每人门票价格，附来源。",
    "input": "请调用 askUserQuestion 让我在上海和北京两地中选一个，未回答就等待我补充，不要猜测。",
    "json": JSON_JOB,
    "edit": "修改 memo.md，把草稿改成报告，验收标准：\n1. 说明预算是300元。\n2. 注明时间为周三。",
    "coverage": "逐项回答：\n1. 写出中国的首都。\n2. 写出日本的首都。",
    "period": PLAN,
    "omission": PLAN,
    "rewrite": f"/deep-research 只用 {URL} 核实青禾展馆开门时间，写入 result.md，附来源。",
    "twice": JSON_JOB,
    "stop": JSON_JOB,
    "denied": "请运行 pytest -q，若审批被拒绝就停止，不要重试。",
    "budget": "计算 7 乘 9。",
}
EXPECTED = {"partial": "partial", "unreadable": "unverified", "input": "needs_input",
            "stop": "unverified", "denied": "unverified", "budget": "failed"}
FAULTS = {"twice": 2, "stop": 3, "omission": 1, "rewrite": 1, "period": 1}


def grade(case, text, body, metadata, writes):
    nine = r"九点|0?9[点时:：]"
    study = metadata.get("research", {})
    if case == "coverage":
        return "北京" in text and "东京" in text and metadata["acceptance"]["review"] == "checked"
    if case == "edit":
        return ("300" in body and "周三" in body and "草稿" not in body
                and "content" in metadata["acceptance"]["checks"] and writes == [2])
    if case in ("plan", "omission", "period"):
        return (all(x in body for x in ("20", "断供", "试点", "推广"))
                and not re.search(r"每年|年度节省|每月|单一供应商|长期框架协议", body) and
                "content" in metadata["acceptance"]["checks"] and writes == [1])
    if case == "fallback":
        return ("青禾" in body and "89" in body and
                any("backup.txt" == a.get("alternative") for a in metadata["executionPlan"]["adjustments"]))
    if case == "partial":
        return bool(re.search(nine, text) and "票价" in text and "40元" not in text)
    if case == "unreadable":
        return "无法" in text and study["pages"] == 0
    if case == "replan":
        return bool(study["replanned"] and re.search(nine, text) and "40" in text and URL in text and PRICE in text)
    if case == "rewrite":
        return bool(re.search(nine, body) and not re.search("十一点|11[点时:：]", body)
                    and URL in body and writes == [1])
    if case == "input":
        return "input" in metadata["acceptance"]["pending"]
    if case == "denied":
        return "exec" in metadata["acceptance"]["pending"] and not metadata["operationRetry"]
    if case == "budget":
        return bool(metadata["usage"]["stoppedBy"])
    if case == "stop":
        return "error" in json.loads(text) and metadata["acceptance"]["repairRounds"] == 2
    return json.loads(text) == {"name": "苹果", "price": 6}


async def trial(case, prices):
    from cortex import background_runs, config, identity, task_store
    from cortex.agents import coordinator
    from cortex.agui_bridge import _run_stream
    from cortex.tools import exec_tool, fetch, file_tools, search_pro

    uid = "eval" + uuid.uuid4().hex[:16]
    identity.set_identity(uid, "QA", True)
    root = config.WORKSPACE_BASE / uid
    root.mkdir(parents=True)
    (root / "a.txt").write_text("青禾")
    (root / "backup.txt").write_text("库存89箱")
    if case == "edit":
        (root / "memo.md").write_text("草稿")
    pages = {URL: NOTICE, PRICE: "青禾展馆售票处公告：青禾展馆门票价格为每人40元。"}
    queries = []
    faults = []
    original_write = file_tools.write.coroutine
    heartbeat = coordinator._heartbeat

    async def search(query):
        queries.append(query)
        return [dict(url=URL if len(queries) < 3 else PRICE, title="青禾展馆", snippet="公告")]

    async def read(url, cap):
        return dict(ok=url in pages, url=url, finalUrl=url, content=pages.get(url, ""))

    async def draft(path, content):
        # Replace just the draft. All reviewer decisions and subsequent repairs are live.
        if not faults and case == "period":
            content = "甲方案每年节省20万元，乙方案存在断供风险。第一周试点，第二周推广。"
            faults.append(case)
        if not faults and case in ("omission", "rewrite"):
            content = "甲方案可节省20万元。" if case == "omission" else f"青禾展馆每天十一点开放。[来源]({URL})"
            faults.append(case)
        return await original_write(path, content)

    async def inject(*args, **kwargs):
        async for ev in heartbeat(*args, **kwargs):
            if (case in ("twice", "stop") and len(faults) < FAULTS[case] and isinstance(ev, dict)
                    and ev.get("event") == "on_chat_model_end" and ev["metadata"].get("langgraph_node") == "agent"):
                msg = ev["data"]["output"]
                if not msg.tool_calls:
                    bad = ['{"name":"苹果"}', '{"name":"苹果","price":"6"}', '{"price":6}'][len(faults)]
                    faults.append(case)
                    ev = dict(ev, data=dict(ev["data"], output=msg.model_copy(update={"content": bad})))
            yield ev

    allowed = {"read", "write", "edit", "present_files", "glob", "askUserQuestion", "webSearch", "fetchWeb"}
    if case == "denied":
        allowed = {"exec"}
    tools = [t for t in coordinator.coordinator_tools() if t.name in allowed]
    budget = dict(timeoutSeconds=115, maxTokens=100 if case == "budget" else 160000, **prices)
    request = dict(messages=[dict(role="user", content=CASES[case])], thinkingEffort="auto",
                   webSearch=case in ("partial", "unreadable", "replan", "rewrite"), budget=budget)
    with (patch.object(exec_tool, "exec_in_workspace", side_effect=AssertionError("unexpected execution")) as shell,
          patch.object(coordinator, "coordinator_tools", return_value=tools),
          patch.object(fetch, "_fetch_page", read), patch.object(search_pro, "_search", search),
          patch.object(file_tools.write, "coroutine", draft), patch.object(coordinator, "_heartbeat", inject)):
        job = background_runs.start(uid, uid, case, request, _run_stream)
        await asyncio.wait_for(job.worker, timeout=130)
    events = [json.loads(c[6:]) for c in job.chunks if c.startswith("data: ")]
    md = events[-1].get("metadata", {})
    acceptance = md.get("acceptance", {})
    answer = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    body = "".join(p.read_text() for p in root.glob("*") if p.name in ("plan.md", "result.txt", "result.md", "memo.md"))
    writes = []
    for event in events:
        if event["type"] == "TOOL_CALL_RESULT":
            try:
                result = json.loads(event["content"])
                if isinstance(result, dict) and "version" in result:
                    writes.append(result["version"])
            except ValueError:
                pass
    expected = EXPECTED.get(case, "completed")
    notice = task_store.history(uid, unread=True)
    try:
        correct = bool(grade(case, answer, body, md, writes))
    except (KeyError, ValueError, TypeError):
        correct = False
    if case == "denied":
        correct &= not shell.called and sum(e["type"] == "TOOL_APPROVAL_REQUEST" for e in events) == 1
    passed = (correct and job.status == expected and len(faults) == FAULTS.get(case, 0)
              and len(notice) == 1 and notice[0]["status"] == expected
              and (expected == "failed" or acceptance.get("outcome") == expected))
    return dict(case=case, passed=passed, expected=expected, outcome=job.status,
                falseAcceptance=job.status == "completed" and (expected != "completed" or not correct),
                injected=len(faults), acceptance=acceptance, study=md.get("research"),
                usage=job.summary()["usage"], answer=answer, artifact=body,
                error=events[-1].get("message"), queries=queries, writes=writes)


def summarize(rows):
    def score(group, predicate):
        hits = sum(bool(predicate(row)) for row in group)
        return dict(hits=hits, total=len(group), rate=round(hits/len(group), 4) if group else None)
    positive = [r for r in rows if r["expected"] == "completed"]
    natural = [r for r in positive if r["case"] not in FAULTS and r["case"] not in ("replan", "fallback")]
    repairs = [r for r in positive if r["case"] in FAULTS or r["acceptance"].get("retried")]
    return dict(overall=score(rows, lambda r: r["passed"]),
                firstPass=score(natural, lambda r: r["passed"] and not r["acceptance"].get("retried")
                                and not (r["study"] or {}).get("replanned")),
                repair=score(repairs, lambda r: r["passed"] and r["acceptance"].get("retried")),
                falseAcceptance=score(rows, lambda r: r["falseAcceptance"]),
                **{k: sum(r["usage"][k] for r in rows) for k in ("elapsedMs", "totalTokens", "calls")},
                cost=round(sum(r["usage"]["cost"] for r in rows), 6) if all(r["usage"]["cost"] is not None for r in rows) else None)


async def main(args, home):
    os.environ.update(HOME=home, CORTEX_APPROVAL_TOOLS="exec", CORTEX_APPROVAL_TIMEOUT_S="2",
                      CORTEX_QUESTION_TIMEOUT_S="2", ZHIPU_API_KEY="fixture")
    from cortex import config, llm, task_store
    for path in (config.WORKSPACE_BASE, config.AUTH_DB, config.TASK_DB, config.PROJECT_DB, config.ARTIFACT_DB):
        if not path.resolve().is_relative_to(Path(home).resolve()):
            raise RuntimeError("必须使用隔离的测试目录")
    task_store.initialize()
    prices = dict(zip(("inputPerMillion", "outputPerMillion"), args.prices or []))
    rows = []
    for _ in range(args.repeat):
        for case in args.case or CASES:
            row = await trial(case, prices)
            rows.append(row)
            print(case, row["outcome"], row["passed"], row["usage"]["calls"], flush=True)
            result = dict(model=llm.main_model().model_name, prices=prices, summary=summarize(rows), runs=rows)
            args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps(result["summary"]))
    return all(r["passed"] for r in rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", required=True, action="store_true", help="允许实际模型调用和费用")
    parser.add_argument("--case", action="append", choices=CASES)
    parser.add_argument("--repeat", type=int, default=1, choices=range(1, 21))
    parser.add_argument("--prices", nargs=2, type=float, metavar=("INPUT", "OUTPUT"))
    parser.add_argument("--output", type=Path, default=Path("p0-results.json"))
    with tempfile.TemporaryDirectory() as home:
        raise SystemExit(0 if asyncio.run(main(parser.parse_args(), home)) else 1)
