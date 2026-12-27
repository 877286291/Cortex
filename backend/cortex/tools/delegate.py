"""Delegation tools: planTask / researchTask and parallel subtasks.

Ports of src/agents/delegate.ts and src/tools/subtasks.ts.
"""
from __future__ import annotations

import asyncio

from langchain_core.messages import HumanMessage
from langchain_core.tools import tool
from langgraph.prebuilt import create_react_agent

from .. import llm
from ..tools.web import webSearch, fetchWeb
from ..tools.datetime_tool import date
from ..tools.unit_calc import unit, calculator
from ..tools.exec_tool import exec as exec_tool
from ..tools.file_tools import read, write, edit, glob, grep

WORKER_INSTRUCTIONS = (
    "You are a focused worker sub-agent of the Cortex platform. You receive exactly ONE "
    "self-contained sub-task. Use your tools to do it well and return a concise, "
    "self-contained answer. Verify facts with tools before stating them. Answer in the same "
    "language as the sub-task. Be concise. Do NOT ask the user anything. "
    "Your file tools (read/write/edit/glob/grep) address the user's workspace by relative "
    "path; your exec tool runs bash in that workspace (working dir /home/workspace). "
    "The workspace root holds only the user's files: put every scratch file you create "
    "(scripts, logs, downloads, intermediates) under the hidden `.tmp/` dir, never at the "
    "root — and say so in your answer when the user needs to see the result."
)

# Tools available to every sub-agent (researchTask / subtasks workers).
WORKER_TOOLS = [webSearch, fetchWeb, date, unit, calculator, exec_tool,
                read, write, edit, glob, grep]


async def _run_agent(prompt: str, tools, instructions: str) -> str:
    graph = create_react_agent(llm.main_model(), tools, prompt=instructions)
    result = await graph.ainvoke({"messages": [HumanMessage(content=prompt)]})
    for m in reversed(result.get("messages", [])):
        if getattr(m, "content", None) and m.type == "ai":
            return m.content
    return ""


@tool
async def planTask(task: str) -> dict:
    """Delegate to the Planner. It returns a tight, ordered plan of concrete steps. Use when the
    user asks for a plan, roadmap, or breakdown.

    Args:
        task: The specific, self-contained goal to hand to the Planner.
    """
    planner_prompt = (
        "You are the Planner, a strategy specialist. Given ONE goal, return 3-6 concrete, "
        "actionable ordered steps plus a one-line milestone. Do not use tools or code."
    )
    return {"answer": await _run_agent(task, [], planner_prompt)}


@tool
async def researchTask(task: str) -> dict:
    """Delegate to the Analyst. It uses web-search, calculator, and exec tools to return a
    factual answer or command output. Use for lookups, definitions, math, or commands.

    Args:
        task: The focused question, computation, or shell command to hand to the Analyst.
    """
    analyst_prompt = (
        "You are a precise specialist. Answer ONE focused task using your tools when they help. "
        "Verify with tool output before stating facts or numbers. Be concise."
    )
    return {"answer": await _run_agent(task, WORKER_TOOLS, analyst_prompt)}


@tool
async def subtasks(tasks: list[dict]) -> dict:
    """Spawn focused sub-agents that work IN PARALLEL on independent sub-tasks and return their
    answers at once. Use ONLY when the task decomposes into 2-5 INDEPENDENT parts. Each sub-task
    must be self-contained. Do NOT use for sequential steps or trivial single questions.

    Args:
        tasks: 2-5 independent sub-tasks, each {task: str} with full context included.
    """
    tasks = tasks[:5]

    async def run_one(i, t):
        try:
            answer = await _run_agent(t.get("task", ""), WORKER_TOOLS, WORKER_INSTRUCTIONS)
            return {"index": i + 1, "task": t.get("task", ""), "ok": True, "answer": answer}
        except Exception as e:
            return {"index": i + 1, "task": t.get("task", ""), "ok": False,
                    "answer": f"子任务执行失败：{e}"}

    results = await asyncio.gather(*(run_one(i, t) for i, t in enumerate(tasks)))
    return {"results": list(results)}
