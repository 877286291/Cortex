"""Tools exposed to the coordinator for the current workspace."""
from __future__ import annotations

from .. import identity
from .web import webSearch, fetchWeb
from .datetime_tool import date
from .unit_calc import unit, calculator
from .exec_tool import exec
from .file_tools import read, write, edit, glob, grep
from .state_tools import todo, userMemory, conversation_search, project_search
from .skill_tools import list_skills, get_skill, save_skill
from .bridge_tools import show_widget, present_files, askUserQuestion
from .browser_tool import browser
from .domain_search import domain_search
from .delegate import planTask, researchTask, subtasks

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
    if not identity.project():
        return [tool for tool in COORDINATOR_TOOLS if tool is not project_search]
    settings = identity.agent_settings()
    tools = COORDINATOR_TOOLS
    access = settings.get("access")
    if access == "readonly":
        from ..agents.turn_check import scoped_tools
        tools = scoped_tools(tools, True)
    if access == "files":
        allowed = {"read", "write", "edit", "grep", "glob", "calculator", "date", "unit",
                   "project_search", "conversation_search", "askUserQuestion", "present_files"}
        tools = [t for t in tools if t.name in allowed]
    if settings.get("skillGrants") is not None:
        # Selected skills can run, but cannot rewrite the account's skill library.
        tools = [t for t in tools if t.name not in {"get_skill", "save_skill"}]
    if access == "readonly" or not settings.get("skills", True):
        tools = [t for t in tools if t.name not in {"list_skills", "get_skill", "save_skill",
                                                  "subtasks", "researchTask", "planTask"}]
    return tools


__all__ = [
    "webSearch", "fetchWeb", "date", "unit", "userMemory", "calculator", "exec",
    "todo", "subtasks", "read", "write", "edit", "glob", "grep", "domain_search",
    "conversation_search", "project_search", "show_widget", "present_files", "askUserQuestion",
    "browser", "planTask", "researchTask", "list_skills", "get_skill", "save_skill",
    "COORDINATOR_TOOLS", "coordinator_tools",
]
