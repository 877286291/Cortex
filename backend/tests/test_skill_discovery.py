"""Offline checks for the coordinator's on-demand skill catalog."""
import asyncio

import pytest

from cortex import identity, skills
from cortex.tools import skill_tools


@pytest.fixture(autouse=True)
def local_skills(tmp_path, monkeypatch):
    monkeypatch.setattr(skills.config, "WORKSPACE_BASE", tmp_path / "workspace")
    monkeypatch.setattr(skills.config, "MY_SKILLS_DIR", tmp_path / "my")
    monkeypatch.setattr(skills.config, "INSTALLED_SKILLS_DIR", tmp_path / "installed")
    monkeypatch.setattr(skills.config, "SHARED_SKILLS_DIR", tmp_path / "shared")
    skills.save_my_skill("alice", "周报", "写周报", "私有指令")


def test_tool_lists_only_invocable_metadata_for_acting_user(tmp_path, monkeypatch):
    monkeypatch.setattr(identity, "user_id", lambda: "alice")
    monkeypatch.setattr(identity, "workspace_id", lambda: "project")
    skills.save_my_skill("bob", "other", "别人的技能", "正文")
    for path in ("installed/alice/team", "shared/team", "shared/market"):
        folder = tmp_path / path
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(
            f"---\nname: {folder.name}\ndescription: 团队技能\n---\n正文", encoding="utf-8")

    catalog = asyncio.run(skill_tools.list_skills.ainvoke({}))
    assert any(row["source"] == "builtin" for row in catalog)
    assert [row for row in catalog if row["source"] != "builtin"] == [
        {"name": "周报", "description": "写周报", "source": "custom"},
        {"name": "team", "description": "团队技能", "source": "installed"},
    ]
    market = skills.list_skills("alice")
    assert [(s.name, s.source) for s in market if s.source != "builtin"] == [
        ("周报", "custom"), ("team", "installed"), ("market", "shared"),
    ]


def test_unknown_command_suggests_available_skills_without_scanning_market(monkeypatch):
    def unexpected_scan():
        raise AssertionError("skill suggestions must not scan the marketplace")

    monkeypatch.setattr(skills.store, "shared_skills", unexpected_scan)
    note = skills.skill_prompt_section("alice", "/unknown")
    assert "/周报" in note
    assert "/deep-research" in note
