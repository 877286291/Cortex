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
    if identity.project():
        return COORDINATOR_TOOLS
    return [tool for tool in COORDINATOR_TOOLS if tool is not project_search]


__all__ = [
    "webSearch", "fetchWeb", "date", "unit", "userMemory", "calculator", "exec",
    "todo", "subtasks", "read", "write", "edit", "glob", "grep", "domain_search",
    "conversation_search", "project_search", "show_widget", "present_files", "askUserQuestion",
    "browser", "planTask", "researchTask", "list_skills", "get_skill", "save_skill",
    "COORDINATOR_TOOLS", "coordinator_tools",
]
