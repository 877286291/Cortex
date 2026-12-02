"""Unit tests for the skill registry (cortex/skills.py)."""
from __future__ import annotations

import textwrap

import pytest

from cortex import skills as S

VALID_MD = """\
---
name: demo-skill
description: 一个演示技能
---
# 演示
按步骤执行：1. 第一步 2. 第二步
"""


def _write(ws_root, rel, content):
    p = ws_root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(textwrap.dedent(content), encoding="utf-8")


# ── parse_skill_md ─────────────────────────────────────────────────────────

def test_parse_valid_skill_md():
    s = S.parse_skill_md(VALID_MD)
    assert s is not None
    assert s.name == "demo-skill"
    assert s.description == "一个演示技能"
    assert "第一步" in s.body
    assert s.source == "custom"


def test_parse_rejects_missing_frontmatter():
    assert S.parse_skill_md("just a body\nno frontmatter") is None


def test_parse_rejects_unclosed_frontmatter():
    assert S.parse_skill_md("---\nname: x\ndescription: y\nno closing fence") is None


@pytest.mark.parametrize("name", ["-lead", "has space", "a" * 65, "", "under_score"])
def test_parse_rejects_invalid_names(name):
    md = f"---\nname: {name}\ndescription: x\n---\nbody\n"
    assert S.parse_skill_md(md) is None


def test_parse_normalizes_uppercase_name():
    s = S.parse_skill_md("---\nname: Upper-CASE\ndescription: x\n---\nbody\n")
    assert s is not None and s.name == "upper-case"


def test_parse_accepts_leading_digit():
    s = S.parse_skill_md("---\nname: 2026-review\ndescription: x\n---\nbody\n")
    assert s is not None and s.name == "2026-review"


def test_parse_rejects_empty_body():
    assert S.parse_skill_md("---\nname: ok\ndescription: x\n---\n   \n") is None


def test_parse_truncates_huge_body():
    md = f"---\nname: big\ndescription: x\n---\n{'x' * (S.MAX_SKILL_BODY_CHARS + 500)}\n"
    s = S.parse_skill_md(md)
    assert s is not None
    assert len(s.body) <= S.MAX_SKILL_BODY_CHARS + 50
    assert "截断" in s.body


# ── parse_skill_command ────────────────────────────────────────────────────

def test_command_with_argument():
    assert S.parse_skill_command("/deep-research 调研国产大模型") == ("deep-research", "调研国产大模型")


def test_command_without_argument():
    assert S.parse_skill_command("/deep-research") == ("deep-research", "")


def test_command_with_multi_line_argument():
    assert S.parse_skill_command("/write-report 写周报\n@notes.md") == ("write-report", "写周报\n@notes.md")


def test_command_is_case_insensitive():
    assert S.parse_skill_command("/Deep-Research x") == ("deep-research", "x")


def test_command_requires_leading_slash_token():
    assert S.parse_skill_command("请调用 /deep-research") is None
    assert S.parse_skill_command("") is None
    assert S.parse_skill_command("hello") is None


def test_command_rejects_bad_names():
    assert S.parse_skill_command("/foo/bar x") is None
    assert S.parse_skill_command("/-lead x") is None
    assert S.parse_skill_command("/under_score x") is None


# ── user_skills / list_skills / resolve_skill ──────────────────────────────

def test_user_skills_scans_workspace(tmp_path):
    _write(tmp_path, "skills/my-skill/SKILL.md", """\
        ---
        name: my-skill
        description: 我的技能
        ---
        步骤 A
        """)
    _write(tmp_path, "skills/another/SKILL.md", """\
        ---
        name: another
        description: 另一个
        ---
        步骤 B
        """)
    # broken files must be skipped, never fatal
    _write(tmp_path, "skills/broken/SKILL.md", "no frontmatter here\n")
    (tmp_path / "skills" / "empty").mkdir(parents=True)
    skills_out = S.user_skills("u1", root=tmp_path)
    assert set(skills_out) == {"my-skill", "another"}
    assert skills_out["my-skill"].source == "custom"


def test_user_skills_ignores_missing_dir(tmp_path):
    assert S.user_skills("u1", root=tmp_path) == {}


def test_list_skills_merges_builtin_first_and_dedups(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    _write(tmp_path, "skills/deep-research/SKILL.md", """\
        ---
        name: deep-research
        description: 用户覆盖内置
        ---
        覆盖内容
        """)
    _write(tmp_path, "skills/custom-only/SKILL.md", """\
        ---
        name: custom-only
        description: 仅自定义
        ---
        内容
        """)
    merged = S.list_skills("u1")
    names = [s.name for s in merged]
    # builtins first, sorted
    for b in sorted(S.builtin_skills()):
        assert names.index(b) < names.index("custom-only")
    # the user's deep-research copy must NOT shadow the builtin
    dr = next(s for s in merged if s.name == "deep-research")
    assert dr.source == "builtin"
    assert "custom-only" in names


def test_resolve_skill_prefers_builtin(tmp_path, monkeypatch):
    _write(tmp_path, "skills/deep-research/SKILL.md", """\
        ---
        name: deep-research
        description: 覆盖
        ---
        覆盖内容
        """)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    got = S.resolve_skill("u1", "deep-research")
    assert got is not None and got.source == "builtin"
    assert S.resolve_skill("u1", "nope") is None


def test_builtin_skills_shipped_set():
    out = S.builtin_skills()
    assert {"deep-research", "code-review", "write-report", "brainstorm", "translate", "summarize"} <= set(out)
    for s in out.values():
        assert s.description
        assert s.body.strip()


# ── skill_prompt_section (system prompt injection) ─────────────────────────

def test_section_injects_active_skill(tmp_path, monkeypatch):
    _write(tmp_path, "skills/my-skill/SKILL.md", """\
        ---
        name: my-skill
        description: 我的技能
        ---
        步骤 A
        """)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    note = S.skill_prompt_section("u1", "/my-skill 帮我做X")
    assert "激活的技能" in note
    assert "/my-skill" in note
    assert "用户参数：帮我做X" in note
    assert "步骤 A" in note


def test_section_known_builtin_without_args(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    note = S.skill_prompt_section("u1", "/brainstorm")
    assert "激活的技能" in note
    assert "用户参数：无" in note
    assert "头脑风暴" in note


def test_section_unknown_command_lists_available(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    note = S.skill_prompt_section("u1", "/no-such-skill 随便")
    assert "未识别" in note
    assert "/no-such-skill" in note
    assert "/deep-research" in note  # available list mentions builtins


def test_section_empty_for_plain_message():
    assert S.skill_prompt_section("u1", "你好，帮我看看文件") == ""
