"""Tools exposed to the coordinator for the current workspace."""
from __future__ import annotations

from .. import config, identity
from .fetch import fetchWeb
from .table import analyze_table
from .extensions import compare_files, add_presets
from .search_pro import webSearch
from .datetime_tool import date
from .unit_calc import unit, calculator
from .exec_tool import exec
from .file_tools import read, write, edit, glob, grep
from .state_tools import todo, userMemory, conversation_search, project_search
from .skill_tools import list_skills, get_skill, save_skill
from .bridge_tools import show_widget, present_files, askUserQuestion
from .browser_tool import browser
from .delegate import planTask, subtasks

COORDINATOR_TOOLS = [
    planTask,
    webSearch,
    fetchWeb,
    date,
    unit,
    userMemory,
    calculator,
    analyze_table,
    compare_files,
    exec,
    todo,
    subtasks,
    read,
    write,
    edit,
    glob,
    grep,
    conversation_search,
    list_skills,
    get_skill,
    save_skill,
    show_widget,
    present_files,
    askUserQuestion,
    browser,
    project_search,
]


def coordinator_tools():
    """Keep the registered tool set and the model's schemas in sync."""
    tools = [t for t in COORDINATOR_TOOLS if t is not webSearch or config.ZHIPU_API_KEY]
    if not identity.project():
        return add_presets([t for t in tools if t is not project_search])
    settings = identity.agent_settings()
    access = settings.get("access")
    if access == "readonly":
        from ..agents.turn_check import scoped_tools
        tools = scoped_tools(tools, True)
    if access == "files":
        allowed = {"read", "write", "edit", "grep", "glob", "calculator", "date", "unit",
                   "project_search", "conversation_search", "askUserQuestion", "present_files", "analyze_table", "compare_files"}
        tools = [t for t in tools if t.name in allowed]
    if settings.get("skillGrants") is not None:
        # Selected skills can run, but cannot rewrite the account's skill library.
        tools = [t for t in tools if t.name not in {"get_skill", "save_skill"}]
    if access == "readonly" or not settings.get("skills", True):
        tools = [t for t in tools if t.name not in {"list_skills", "get_skill", "save_skill",
                                                  "subtasks", "planTask"}]
    return add_presets(tools)


__all__ = [
    "webSearch", "fetchWeb", "date", "unit", "userMemory", "calculator", "exec",
    "todo", "subtasks", "analyze_table", "compare_files", "read", "write", "edit", "glob", "grep",
    "conversation_search", "project_search", "show_widget", "present_files", "askUserQuestion",
    "browser", "planTask", "list_skills", "get_skill", "save_skill",
    "COORDINATOR_TOOLS", "coordinator_tools",
]
