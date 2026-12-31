import asyncio
import json

import pytest
from pydantic import ValidationError

from cortex import config, files, identity
from cortex.agents.tool_context import compact_schema, selected_names
from cortex.agents.turn_check import scoped_tools
from cortex.tools import compare_files, coordinator_tools


def test_extension_never_exposes_unapproved_parameters_or_tools(monkeypatch):
    monkeypatch.setattr(identity, "project", lambda: None)
    def spec(name, tool, **fixed):
        return dict(name=name, tool=tool, description="read-only preset", fixed=fixed)
    monkeypatch.setattr(config, "TOOL_PRESETS", json.dumps([
        spec("ext_cm", "unit", from_="m", to="cm"),
        spec("ext_write", "write", path="no"), spec("ext_project", "project_search", source="a.md"),
        spec("ext_bad", "grep", bogus=True), spec("ext_badtype", "grep", maxMatches="xx"),
        spec("exec", "unit", from_="m"), spec("ext_exec", "exec", command="ls")]))
    tools = scoped_tools(coordinator_tools(), True)
    presets = [t for t in tools if t.name.startswith("ext_")]
    assert [tool.name for tool in presets] == ["ext_cm"]
    assert "ext_cm" in selected_names("用 ext_cm 换算", tools)
    params = compact_schema(presets[0])["function"]["parameters"]
    assert list(params["properties"]) == ["value"]
    assert "200" in str(asyncio.run(presets[0].ainvoke({"value": 2})))
    with pytest.raises(ValidationError):
        asyncio.run(presets[0].ainvoke({"value": 2, "to": "km"}))


def test_diff_scope_and_truncation(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)
    monkeypatch.setattr(identity, "workspace_id", lambda: "one")
    args = dict(left="a.txt", right="b.txt")
    for name in args.values():
        files.write_text_file("one", name, "line\n")
    assert asyncio.run(compare_files.ainvoke(args))["identical"]
    files.write_text_file("one", "b.txt", "changed\n")
    assert "+changed" in asyncio.run(compare_files.ainvoke(args))["diff"]
    files.write_text_file("one", "b.txt", "z" * 15000)
    assert asyncio.run(compare_files.ainvoke(args))["truncated"]
    with pytest.raises(ValueError, match="workspace"):
        asyncio.run(compare_files.ainvoke(dict(args, right="../b.txt")))
