"""Learn from verified tool routes and failed checks, never from free-form instructions."""
import logging
import re
import sqlite3
import time

from . import task_store

_TOPICS = {
    "关联": r"关联|联接|\bjoin\b",
    "表格": r"表格|分组|汇总|analyze_table|\.csv|\.xlsx|excel",
    "浏览器": r"浏览器|网页操作|browser|下拉框",
    "委派": r"委派|子任务|subtasks|reviewer|并行",
    "命令": r"测试|执行命令|pytest|npm |运行脚本|\bexec\b",
    "结构化输出": r"json|必填字段",
    "交付": r"写入|交付|保存到|生成文件|present_files",
    "文件": r"读取|文件|\.txt|\.md",
    "逐项回答": r"逐项回答|验收条件|验收标准",
}
_RULES = {
    "analyze_table": "先核实列名和筛选范围，关联时分别核对左右表键，并检查右键唯一性。",
    "read": "先核实工作区相对路径，有多个同名文件时询问，不猜测。",
    "browser": "先用 elements 确认唯一控件，操作后用 wait 或 snapshot 核实结果。",
    "subtasks": "分开独立步骤，只读任务不要设置 expected_files，验收时逐项核对证据。",
    "exec": "核实每条要求的命令及其退出码，未授权或失败不得声称通过。",
    "output": "提交前逐一核对必填字段、数据类型和原文要求。",
    "coverage": "对照所有子问题逐项检查漏答。",
    "content": "写入前逐项核实成品内容、数字口径及引文，不自行添加事实。",
    "write": "先读清输入资料，再核对目标路径和文件内容，写后验证版本。",
    "present_files": "交付前确认文件已归档，按同一版本展示文件卡片。",
    "groupSum": "以全表复算的分组合计为准，确认正文和文件一致。",
}
_TOOLS = frozenset("glob grep read analyze_table calculator write edit present_files exec browser subtasks project_search compare_files".split())
_TTL = 30 * 86400


def listing(uid, workspace):
    with task_store.connection() as db:
        rows = db.execute("""SELECT topic,method,hits,updated FROM experience
            WHERE uid=? AND workspace=? AND updated>? ORDER BY updated DESC,hits DESC LIMIT 32""",
                          (uid, workspace, int(time.time()) - _TTL)).fetchall()
    items = []
    for topic, method, hits, updated in rows:
        if topic not in _TOPICS:
            continue
        if method in _RULES:
            hint = _RULES[method]
        elif method.startswith("+") and set(method[1:].split(",")) <= _TOOLS:
            hint = "此前核验过的工具顺序为 " + " → ".join(method[1:].split(","))
        else:
            continue
        items.append(dict(topic=topic, kind="method" if method.startswith("+") else "correction",
                          hint=hint, hits=hits, updatedAt=updated * 1000))
    return items


def clear(uid, workspace):
    with task_store.connection() as db:
        db.execute("DELETE FROM experience WHERE uid=? AND workspace=?", (uid, workspace))


class Turn:
    def __init__(self, uid, workspace, query):
        self.uid, self.workspace = uid, workspace
        self.topic = next((k for k, pattern in _TOPICS.items() if re.search(pattern, query, re.I)), None)
        self.route = []
        self.errors = set()
        self.prompt = ""
        self.learned = 0
        if re.search(r"(?:不|别|不要|禁止|无需)(?:再)?(?:使用|保存|记录|记住|学习|积累|参考)|do not (?:learn|remember|use)", query, re.I):
            self.topic = None
        if self.topic:
            try:
                relevant = [r for r in listing(uid, workspace) if r["topic"] == self.topic]
                chosen = [next((r for r in relevant if r["kind"] == kind), None) for kind in ("correction", "method")]
                self.prompt = " ".join(r["hint"] for r in chosen if r)
            except sqlite3.Error:
                logging.warning("任务经验暂不可用")

    def observe(self, name, data, error):
        if not self.topic or data.get("rejected"):
            return
        if (error or data.get("error") or data.get("ok") is False or data.get("timedOut")
                or name == "exec" and data.get("exitCode") != 0
                or name == "browser" and isinstance(data.get("result"), dict) and data["result"].get("found") is False):
            if name in _RULES:
                self.errors.add(name)
        elif name in _TOOLS and name not in self.route and len(self.route) < 6:
            self.route.append(name)

    def finish(self, report, corrected=False):
        if not self.topic:
            return
        methods = self.errors | (_RULES.keys() & (report.get("pending", []) + report.get("corrections", [])))
        if corrected:
            methods.add("groupSum")
        if report.get("status") == "checked" and report.get("checks") and self.route:
            methods.add("+" + ",".join(self.route))
        if not methods:
            return
        now = int(time.time())
        args = self.uid, self.workspace
        try:
            with task_store.connection() as db:
                db.execute("DELETE FROM experience WHERE uid=? AND workspace=? AND updated<=?", (*args, now - _TTL))
                db.executemany("""INSERT INTO experience(uid,workspace,topic,method,hits,updated)
                                 VALUES(?,?,?,?,1,?) ON CONFLICT(uid,workspace,topic,method)
                                 DO UPDATE SET hits=hits+1,updated=excluded.updated""",
                               [(*args, self.topic, method, now) for method in sorted(methods)])
                db.execute("""DELETE FROM experience WHERE rowid IN
                            (SELECT rowid FROM experience WHERE uid=? AND workspace=?
                             ORDER BY updated DESC,hits DESC,rowid DESC LIMIT -1 OFFSET 32)""", args)
            self.learned = len(methods)
        except sqlite3.Error:
            logging.warning("任务经验未保存")
