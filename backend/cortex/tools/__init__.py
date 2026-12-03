"""Tool registry for the coordinator (mirrors src/tools/index.ts + coordinator.ts)."""
from __future__ import annotations

from .web import webSearch, fetchWeb
from .datetime_tool import date
from .unit_calc import unit, calculator
from .exec_tool import exec
from .file_tools import read, write, edit, glob, grep
from .state_tools import todo, userMemory, conversation_search
from .skill_tools import get_skill, save_skill
from .bridge_tools import show_widget, present_files, askUserQuestion
from .browser_tool import browser
from .domain_search import domain_search
from .delegate import planTask, researchTask, subtasks

# All tools the coordinator is registered with (same set as the Node backend).
COORDINATOR_TOOLS = [
    planTask,
    researchTask,
    webSearch,
    fetchWeb,
    date,
    unit,
    userMemory,
    calculator,
    exec,
    todo,
    subtasks,
    read,
    write,
    edit,
    glob,
    grep,
    domain_search,
    conversation_search,
    get_skill,
    save_skill,
    show_widget,
    present_files,
    askUserQuestion,
    browser,
]

__all__ = [
    "webSearch", "fetchWeb", "date", "unit", "userMemory", "calculator", "exec",
    "todo", "subtasks", "read", "write", "edit", "glob", "grep", "domain_search",
    "conversation_search", "show_widget", "present_files", "askUserQuestion",
    "browser", "planTask", "researchTask", "get_skill", "save_skill",
    "COORDINATOR_TOOLS",
]
