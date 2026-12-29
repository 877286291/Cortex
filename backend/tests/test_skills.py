"""Unit tests for the skill registry (cortex/skills.py)."""
from __future__ import annotations

import json
import shutil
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


def test_parse_preserves_name_case():
    s = S.parse_skill_md("---\nname: Upper-CASE\ndescription: x\n---\nbody\n")
    assert s is not None and s.name == "Upper-CASE"


def test_parse_category_frontmatter():
    s = S.parse_skill_md("---\nname: cat-skill\ndescription: x\ncategory: Research\n---\nbody\n")
    assert s is not None and s.category == "research"

    # invalid category values are dropped (frontend falls back to 其他)
    for bad in ("中文!", "a" * 33, "a b"):
        s = S.parse_skill_md(f"---\nname: cat-skill\ndescription: x\ncategory: {bad}\n---\nbody\n")
        assert s is not None and s.category is None

    # no category key at all
    s = S.parse_skill_md("---\nname: cat-skill\ndescription: x\n---\nbody\n")
    assert s is not None and s.category is None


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


def test_command_preserves_case():
    assert S.parse_skill_command("/Deep-Research x") == ("Deep-Research", "x")


def test_command_requires_leading_slash_token():
    assert S.parse_skill_command("请调用 /deep-research") is None
    assert S.parse_skill_command("") is None
    assert S.parse_skill_command("hello") is None


def test_command_rejects_bad_names():
    assert S.parse_skill_command("/foo/bar x") is None
    assert S.parse_skill_command("/-lead x") is None
    assert S.parse_skill_command("/under_score x") is None


def test_command_chinese_name():
    assert S.parse_skill_command("/周报助手 生成本周") == ("周报助手", "生成本周")
    assert S.parse_skill_command("/周报助手") == ("周报助手", "")
    assert S.parse_skill_command("/周报-helper-2 参数") == ("周报-helper-2", "参数")


# ── user_skills / list_skills / resolve_skill ──────────────────────────────

def test_user_skills_scans_my_skills_root(tmp_path):
    _write(tmp_path, "my-skill/SKILL.md", """\
        ---
        name: my-skill
        description: 我的技能
        ---
        步骤 A
        """)
    _write(tmp_path, "another/SKILL.md", """\
        ---
        name: another
        description: 另一个
        ---
        步骤 B
        """)
    # broken files must be skipped, never fatal
    _write(tmp_path, "broken/SKILL.md", "no frontmatter here\n")
    (tmp_path / "empty").mkdir(parents=True)
    skills_out = S.user_skills("u1", root=tmp_path)
    assert set(skills_out) == {"my-skill", "another"}
    assert skills_out["my-skill"].source == "custom"


def test_user_skills_chinese_dir_name(tmp_path):
    _write(tmp_path, "周报助手/SKILL.md", """\
        ---
        name: 周报助手
        description: 自动写周报
        ---
        步骤 A
        """)
    skills_out = S.user_skills("u1", root=tmp_path)
    assert set(skills_out) == {"周报助手"}
    assert skills_out["周报助手"].source == "custom"


def test_parse_chinese_name():
    s = S.parse_skill_md("---\nname: 周报助手\ndescription: 自动写周报\n---\n步骤\n")
    assert s is not None and s.name == "周报助手"
    s2 = S.parse_skill_md("---\nname: 周报-helper-2\ndescription: x\n---\nbody\n")
    assert s2 is not None and s2.name == "周报-helper-2"
    # still rejected: leading hyphen, underscore
    assert S.parse_skill_md("---\nname: -中文\ndescription: x\n---\nbody\n") is None
    assert S.parse_skill_md("---\nname: 下_划线\ndescription: x\n---\nbody\n") is None


def test_user_skills_ignores_missing_dir(tmp_path):
    assert S.user_skills("u1", root=tmp_path) == {}


def test_list_skills_merges_builtin_first_and_dedups(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
    _write(tmp_path, "myskills/u1/deep-research/SKILL.md", """\
        ---
        name: deep-research
        description: 用户覆盖内置
        ---
        覆盖内容
        """)
    _write(tmp_path, "myskills/u1/custom-only/SKILL.md", """\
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
    _write(tmp_path, "myskills/u1/deep-research/SKILL.md", """\
        ---
        name: deep-research
        description: 覆盖
        ---
        覆盖内容
        """)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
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
    _write(tmp_path, "myskills/u1/my-skill/SKILL.md", """\
        ---
        name: my-skill
        description: 我的技能
        ---
        步骤 A
        """)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
    note = S.skill_prompt_section("u1", "/my-skill 帮我做X")
    assert "激活的技能" in note
    assert "/my-skill" in note
    assert "用户参数：帮我做X" in note
    assert "步骤 A" in note


def test_section_known_builtin_without_args(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
    note = S.skill_prompt_section("u1", "/brainstorm")
    assert "激活的技能" in note
    assert "用户参数：无" in note
    assert "头脑风暴" in note


def test_section_unknown_command_lists_available(tmp_path, monkeypatch):
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
    note = S.skill_prompt_section("u1", "/no-such-skill 随便")
    assert "未识别" in note
    assert "/no-such-skill" in note
    assert "/deep-research" in note  # available list mentions builtins


def test_section_empty_for_plain_message():
    assert S.skill_prompt_section("u1", "你好，帮我看看文件") == ""


# ── shared skills (publish / install / uninstall / restore) ───────────────

def _skill_md(name, desc="描述", body="步骤"):
    return f"---\nname: {name}\ndescription: {desc}\n---\n{body}\n"


@pytest.fixture
def shared_env(tmp_path, monkeypatch):
    """Isolated shared library + hidden install/my-skills dirs + one workspace per test user."""
    shared = tmp_path / "shared"
    installed = tmp_path / "installed"
    myskills = tmp_path / "myskills"
    workspaces = {uid: tmp_path / f"ws-{uid}" for uid in ("u1", "u2", "u3")}
    ms = {uid: myskills / uid for uid in ("u1", "u2", "u3")}
    monkeypatch.setattr(S.config, "SHARED_SKILLS_DIR", shared)
    monkeypatch.setattr(S.config, "INSTALLED_SKILLS_DIR", installed)
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", myskills)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid, _ws=workspaces: _ws[uid])
    return shared, workspaces, installed, ms


def _seed(my_root, name, body="步骤", helper=None):
    """Write <my_root>/<name>/SKILL.md (plus an optional helper file) into a my-skills root."""
    d = my_root / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(_skill_md(name, body=body), encoding="utf-8")
    if helper:
        (d / helper[0]).parent.mkdir(parents=True, exist_ok=True)
        (d / helper[0]).write_text(helper[1], encoding="utf-8")
    return d


def test_shared_skills_scans_with_meta(shared_env):
    shared, _, _, _ = shared_env
    d = shared / "team-skill"
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(_skill_md("team-skill", "团队技能", "团队步骤"), encoding="utf-8")
    (d / S.SHARED_META_FILE).write_text(
        json.dumps({"owner_uid": "u1", "owner_name": "张三", "published_at": "2026-12-02T00:00:00+00:00"}),
        encoding="utf-8",
    )
    # broken entries are skipped, never fatal
    (shared / "broken").mkdir()
    (shared / "broken" / "SKILL.md").write_text("no frontmatter\n", encoding="utf-8")

    out = S.shared_skills()
    assert set(out) == {"team-skill"}
    s = out["team-skill"]
    assert s.source == "shared"
    assert s.publisher == "张三"
    assert s.owner_uid == "u1"
    assert s.published_at == "2026-12-02T00:00:00+00:00"


def test_publish_copies_helper_files_and_meta(shared_env):
    shared, ws, _, ms = shared_env
    _seed(ms["u1"], "my-skill", helper=("refs/note.md", "辅助说明"))
    S.publish_skill("u1", "my-skill", "张三")

    dst = shared / "my-skill"
    assert (dst / "SKILL.md").is_file()
    assert (dst / "refs" / "note.md").is_file()
    assert (dst / S.SHARED_META_FILE).is_file()
    meta = json.loads((dst / S.SHARED_META_FILE).read_text(encoding="utf-8"))
    assert meta["owner_uid"] == "u1"
    assert meta["owner_name"] == "张三"
    assert "published_at" in meta
    assert S.shared_skills()["my-skill"].publisher == "张三"


def test_publish_requires_valid_skill_md(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "bad-name", body="")  # empty body -> unparseable
    with pytest.raises(ValueError):
        S.publish_skill("u1", "bad-name", "张三")

    with pytest.raises(FileNotFoundError):
        S.publish_skill("u1", "missing", "张三")


def test_publish_rejects_builtin_name(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "deep-research")
    with pytest.raises(ValueError):
        S.publish_skill("u1", "deep-research", "张三")


def test_publish_rejects_frontmatter_name_mismatch(shared_env):
    _, ws, _, ms = shared_env
    d = ms["u1"] / "alpha"
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(_skill_md("beta"), encoding="utf-8")
    with pytest.raises(ValueError):
        S.publish_skill("u1", "alpha", "张三")


def test_publish_rejects_foreign_ownership_allows_owner_update(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill", body="v1")
    S.publish_skill("u1", "team-skill", "张三")

    # another user cannot take over the name
    _seed(ms["u2"], "team-skill", body="v2")
    with pytest.raises(ValueError):
        S.publish_skill("u2", "team-skill", "李四")

    # the owner re-publishes (update)
    (ms["u1"] / "team-skill" / "SKILL.md").write_text(
        _skill_md("team-skill", body="v2"), encoding="utf-8"
    )
    S.publish_skill("u1", "team-skill", "张三")
    assert "v2" in S.shared_skills()["team-skill"].body


def test_unpublish_owner_only(shared_env):
    shared, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill")
    S.publish_skill("u1", "team-skill", "张三")

    with pytest.raises(PermissionError):
        S.unpublish_skill("u2", "team-skill")
    assert (shared / "team-skill").is_dir()

    S.unpublish_skill("u1", "team-skill")
    assert not (shared / "team-skill").exists()
    with pytest.raises(FileNotFoundError):
        S.unpublish_skill("u1", "team-skill")


def test_install_goes_to_hidden_dir_not_workspace(shared_env):
    _, ws, installed, ms = shared_env
    _seed(ms["u1"], "team-skill")
    S.publish_skill("u1", "team-skill", "张三")

    S.install_skill("u2", "team-skill")
    # lives under the hidden per-user install dir — NOT in the workspace
    assert (installed / "u2" / "team-skill" / "SKILL.md").is_file()
    assert not (ws["u2"] / "skills" / "team-skill").exists()
    assert not (installed / "u2" / "team-skill" / S.SHARED_META_FILE).exists()

    # invocable for the installer; the installed entry hides the shared one
    assert S.resolve_skill("u2", "team-skill").source == "installed"
    names = [s.name for s in S.list_skills("u2")]
    assert names.count("team-skill") == 1
    me = next(s for s in S.list_skills("u2") if s.name == "team-skill")
    assert me.source == "installed"

    with pytest.raises(FileNotFoundError):
        S.install_skill("u2", "missing")


def test_shared_not_invocable_without_install(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill")
    S.publish_skill("u1", "team-skill", "张三")

    # u3 never installed it: the marketplace lists it, but it cannot resolve
    assert S.resolve_skill("u3", "team-skill") is None
    assert all(s.name != "team-skill" for s in S.available_skills("u3"))
    assert any(s.name == "team-skill" and s.source == "shared" for s in S.list_skills("u3"))

    # after installing, it becomes invocable and leaves the shared tier
    S.install_skill("u3", "team-skill")
    assert S.resolve_skill("u3", "team-skill").source == "installed"
    assert any(s.name == "team-skill" and s.source == "installed" for s in S.available_skills("u3"))


def test_uninstall_removes_availability(shared_env):
    _, ws, installed, ms = shared_env
    _seed(ms["u1"], "team-skill")
    S.publish_skill("u1", "team-skill", "张三")
    S.install_skill("u2", "team-skill")

    S.uninstall_skill("u2", "team-skill")
    assert not (installed / "u2" / "team-skill").exists()
    # the shared library is NOT a fallback — gone until re-installed
    assert S.resolve_skill("u2", "team-skill") is None
    with pytest.raises(FileNotFoundError):
        S.uninstall_skill("u2", "team-skill")


def test_restore_owner_only_into_workspace(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill", body="v1")
    S.publish_skill("u1", "team-skill", "张三")

    # a non-publisher cannot restore
    with pytest.raises(PermissionError):
        S.restore_skill("u2", "team-skill")

    # the publisher (local copy lost) restores the published version to edit
    shutil.rmtree(ms["u1"] / "team-skill")
    S.restore_skill("u1", "team-skill")
    assert (ms["u1"] / "team-skill" / "SKILL.md").is_file()
    restored = S.resolve_skill("u1", "team-skill")
    assert restored.source == "custom"
    assert "v1" in restored.body


def test_resolve_preserves_case_with_ci_fallback(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "My-Skill")
    # exact case resolves
    assert S.resolve_skill("u1", "My-Skill").source == "custom"
    # different case resolves via the case-insensitive fallback
    assert S.resolve_skill("u1", "my-skill").source == "custom"
    # other users have no such skill at all
    assert S.resolve_skill("u2", "My-Skill") is None
    # two different cases are two different skills
    _seed(ms["u1"], "my-skill", body="另一个")
    assert S.resolve_skill("u1", "my-skill").description is not None
    assert S.resolve_skill("u1", "My-Skill").name == "My-Skill"
    assert S.resolve_skill("u1", "my-skill").name == "my-skill"


def test_delete_workspace_copy(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill", body="v1")
    S.publish_skill("u1", "team-skill", "张三")

    # deleting the local copy leaves the PUBLISHED version in the library
    S.delete_skill("u1", "team-skill")
    assert not (ms["u1"] / "team-skill").exists()
    assert "team-skill" in S.shared_skills()
    # no local copy + shared is not directly invocable
    assert S.resolve_skill("u1", "team-skill") is None

    with pytest.raises(FileNotFoundError):
        S.delete_skill("u1", "team-skill")
    # u2 has no workspace copy either
    with pytest.raises(FileNotFoundError):
        S.delete_skill("u2", "team-skill")


def test_update_installed_when_owner_republished(shared_env):
    _, ws, installed, ms = shared_env
    _seed(ms["u1"], "team-skill", body="v1")
    S.publish_skill("u1", "team-skill", "张三")
    S.install_skill("u2", "team-skill")

    # published version unchanged → nothing to update
    assert not S.has_skill_update("u2", "team-skill")

    # owner edits the local copy and re-publishes → the install is stale
    d = ms["u1"] / "team-skill"
    (d / "SKILL.md").write_text(_skill_md("team-skill", body="v2"), encoding="utf-8")
    S.publish_skill("u1", "team-skill", "张三")
    assert S.has_skill_update("u2", "team-skill")

    # one-click update replaces the snapshot in place
    S.update_skill("u2", "team-skill")
    body = (installed / "u2" / "team-skill" / "SKILL.md").read_text(encoding="utf-8")
    assert "v2" in body
    assert not S.has_skill_update("u2", "team-skill")

    # updating a not-installed skill raises
    with pytest.raises(FileNotFoundError):
        S.update_skill("u3", "team-skill")


def test_list_skills_order_builtin_custom_installed_shared(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill")
    S.publish_skill("u1", "team-skill", "张三")
    _seed(ms["u1"], "aaa-mine")
    S.install_skill("u2", "team-skill")

    builtins = sorted(S.builtin_skills())

    # u3 (installed nothing): builtins, then the shared marketplace entry
    names3 = [s.name for s in S.list_skills("u3")]
    assert names3[: len(builtins)] == builtins
    assert names3[len(builtins)] == "team-skill"

    # u2: builtins, then their installed copy (shared entry hidden)
    names2 = [s.name for s in S.list_skills("u2")]
    assert names2[: len(builtins)] == builtins
    assert names2[len(builtins)] == "team-skill"
    assert names2.count("team-skill") == 1

    # u1 (publisher, local copy kept): builtins, then customs; shared hidden
    names1 = [s.name for s in S.list_skills("u1")]
    assert names1[: len(builtins)] == builtins
    assert "team-skill" in names1[len(builtins):]
    assert names1.count("team-skill") == 1


def test_publish_rejects_oversized_dir(shared_env, monkeypatch):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "big-skill", helper=("refs/blob.md", "x" * 300))
    monkeypatch.setattr(S.model, "MAX_SHARED_SKILL_BYTES", 100)
    with pytest.raises(ValueError):
        S.publish_skill("u1", "big-skill", "张三")


# ── my-skills store: legacy migration + CRUD ───────────────────────────────

def test_migration_moves_workspace_skills(tmp_path, monkeypatch):
    """Legacy <workspace>/skills/<name>/ dirs move into the hidden store."""
    ws = tmp_path / "ws"
    myskills = tmp_path / "myskills"
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", myskills)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: ws)
    _write(ws, "skills/legacy-skill/SKILL.md", _skill_md("legacy-skill", body="旧版"))
    (ws / "skills" / "not-a-skill").mkdir(parents=True)  # no SKILL.md → untouched

    out = S.user_skills("u1")
    assert set(out) == {"legacy-skill"}
    assert (myskills / "u1" / "legacy-skill" / "SKILL.md").is_file()
    assert not (ws / "skills" / "legacy-skill").exists()
    # non-skill dirs stay, so the skills dir is kept (not empty)
    assert (ws / "skills" / "not-a-skill").is_dir()


def test_migration_hidden_copy_wins(tmp_path, monkeypatch):
    ws = tmp_path / "ws"
    myskills = tmp_path / "myskills"
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", myskills)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: ws)
    _write(ws, "skills/legacy-skill/SKILL.md", _skill_md("legacy-skill", body="工作区副本"))
    _write(myskills, "u1/legacy-skill/SKILL.md", _skill_md("legacy-skill", body="隐藏副本"))

    S.user_skills("u1")
    assert "隐藏副本" in S.user_skills("u1")["legacy-skill"].body
    # the now-empty workspace skills dir is removed
    assert not (ws / "skills").exists()


def test_save_my_skill_create_and_overwrite(shared_env):
    _, _, _, ms = shared_env
    s = S.save_my_skill("u1", "周报助手", "自动写周报", "步骤一")
    assert s.name == "周报助手"
    assert (ms["u1"] / "周报助手" / "SKILL.md").is_file()

    # overwrite keeps helper files
    (ms["u1"] / "周报助手" / "refs").mkdir()
    (ms["u1"] / "周报助手" / "refs" / "x.md").write_text("x", encoding="utf-8")
    S.save_my_skill("u1", "周报助手", "自动写周报", "步骤二", category="writing")
    content = (ms["u1"] / "周报助手" / "SKILL.md").read_text(encoding="utf-8")
    assert "步骤二" in content and "category: writing" in content
    assert (ms["u1"] / "周报助手" / "refs" / "x.md").is_file()

    # invalid name / empty body rejected
    with pytest.raises(ValueError):
        S.save_my_skill("u1", "bad name", "d", "b")
    with pytest.raises(ValueError):
        S.save_my_skill("u1", "周报助手", "d", "   ")

    c = S.get_my_skill_content("u1", "周报助手")
    assert c["body"] == "步骤二" and c["category"] == "writing"
    with pytest.raises(FileNotFoundError):
        S.get_my_skill_content("u1", "nope")


def test_edit_my_skill_rename(shared_env):
    _, _, _, ms = shared_env
    _seed(ms["u1"], "old-name")
    (ms["u1"] / "old-name" / "refs").mkdir()
    (ms["u1"] / "old-name" / "refs" / "x.md").write_text("x", encoding="utf-8")

    s = S.edit_my_skill("u1", "old-name", "New-Name", "描述", None, "正文")
    assert s.name == "New-Name"
    assert (ms["u1"] / "New-Name" / "refs" / "x.md").is_file()
    assert not (ms["u1"] / "old-name").exists()

    # renaming onto an existing name is rejected
    _seed(ms["u1"], "taken")
    with pytest.raises(ValueError):
        S.edit_my_skill("u1", "New-Name", "taken", "d", None, "b")
    with pytest.raises(FileNotFoundError):
        S.edit_my_skill("u2", "New-Name", None, "d", None, "b")


def test_upload_my_skill(shared_env):
    _, _, _, ms = shared_env
    s = S.upload_my_skill(
        "u1",
        "up-skill",
        [("SKILL.md", _skill_md("up-skill").encode("utf-8")), ("refs/a.md", b"helper")],
    )
    assert s.name == "up-skill"
    assert (ms["u1"] / "up-skill" / "refs" / "a.md").is_file()

    # missing SKILL.md / name mismatch / path escape are rejected,
    # and failed uploads leave nothing behind
    with pytest.raises(ValueError):
        S.upload_my_skill("u1", "up2", [("refs/a.md", b"x")])
    with pytest.raises(ValueError):
        S.upload_my_skill("u1", "up3", [("SKILL.md", _skill_md("other").encode("utf-8"))])
    with pytest.raises(ValueError):
        S.upload_my_skill("u1", "up4", [("../evil.md", b"x")])
    for n in ("up2", "up3", "up4"):
        assert not (ms["u1"] / n).exists()


# ── helper-file sync into the workspace (.skills/<name>/) ──────────────────

def test_sync_mirrors_helper_files_and_notes_path(shared_env):
    _, ws, _, ms = shared_env
    d = _seed(ms["u1"], "oa-skill", body="先读 prompts/a.md 再作答", helper=("prompts/a.md", "模板 A"))
    (d / "meta.txt").write_text("附件", encoding="utf-8")

    note = S.skill_prompt_section("u1", "/oa-skill 案例8")
    assert "先读 prompts/a.md 再作答" in note
    assert ".skills/oa-skill" in note
    assert ".skills/oa-skill/prompts/a.md" in note
    assert ".skills/oa-skill/meta.txt" in note

    base = ws["u1"] / S.WS_SKILLS_DIRNAME / "oa-skill"
    assert (base / "prompts" / "a.md").read_text(encoding="utf-8") == "模板 A"
    assert (base / "meta.txt").read_text(encoding="utf-8") == "附件"
    assert (base / "SKILL.md").is_file()  # mirrored too, for reference


def test_sync_is_idempotent_and_prunes_stale(shared_env):
    _, ws, _, ms = shared_env
    d = _seed(ms["u1"], "sync-skill", helper=("a.md", "v1"))
    (d / "refs" / "keep.md").parent.mkdir(parents=True)
    (d / "refs" / "keep.md").write_text("keep", encoding="utf-8")
    base = ws["u1"] / S.WS_SKILLS_DIRNAME / "sync-skill"

    S.sync_skill_to_workspace("u1", S.resolve_skill("u1", "sync-skill"))
    assert (base / "a.md").read_text(encoding="utf-8") == "v1"
    assert (base / "refs" / "keep.md").read_text(encoding="utf-8") == "keep"

    # re-sync: unchanged files are fine; changed / added / removed are followed
    (d / "a.md").write_text("v2", encoding="utf-8")
    (d / "new.md").write_text("new", encoding="utf-8")
    (d / "refs" / "keep.md").unlink()
    S.sync_skill_to_workspace("u1", S.resolve_skill("u1", "sync-skill"))
    assert (base / "a.md").read_text(encoding="utf-8") == "v2"
    assert (base / "new.md").read_text(encoding="utf-8") == "new"
    assert not (base / "refs").exists()  # emptied subdirs are pruned


def test_sync_skips_meta_file(shared_env):
    _, ws, _, ms = shared_env
    d = _seed(ms["u1"], "meta-skill", helper=("a.md", "x"))
    (d / S.SHARED_META_FILE).write_text("{}", encoding="utf-8")
    S.sync_skill_to_workspace("u1", S.resolve_skill("u1", "meta-skill"))
    base = ws["u1"] / S.WS_SKILLS_DIRNAME / "meta-skill"
    assert not (base / S.SHARED_META_FILE).exists()
    assert (base / "a.md").is_file()


def test_sync_noop_for_body_only_skill(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "plain-skill")
    note = S.skill_prompt_section("u1", "/plain-skill 干活")
    assert "激活的技能" in note
    assert S.WS_SKILLS_DIRNAME not in note
    assert not (ws["u1"] / S.WS_SKILLS_DIRNAME).exists()


def test_sync_builtin_skill_helpers(tmp_path, monkeypatch):
    builtin = tmp_path / "builtins"
    (builtin / "deep-research" / "scripts").mkdir(parents=True)
    (builtin / "deep-research" / "SKILL.md").write_text(
        _skill_md("deep-research", "调研", "步骤"), encoding="utf-8")
    (builtin / "deep-research" / "scripts" / "run.py").write_text("print(1)\n", encoding="utf-8")
    monkeypatch.setattr(S.model, "BUILTIN_DIR", builtin)
    monkeypatch.setattr(S.files, "workspace_root", lambda uid: tmp_path / "ws")
    monkeypatch.setattr(S.config, "MY_SKILLS_DIR", tmp_path / "myskills")
    S.clear_cache()
    try:
        note = S.skill_prompt_section("u1", "/deep-research 主题")
        assert ".skills/deep-research" in note
        assert (tmp_path / "ws" / ".skills" / "deep-research" / "scripts" / "run.py").is_file()
    finally:
        S.clear_cache()


def test_delete_skill_removes_workspace_copy(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "del-skill", helper=("a.md", "x"))
    S.sync_skill_to_workspace("u1", S.resolve_skill("u1", "del-skill"))
    base = ws["u1"] / S.WS_SKILLS_DIRNAME / "del-skill"
    assert base.is_dir()
    S.delete_skill("u1", "del-skill")
    assert not base.exists()


def test_uninstall_skill_removes_workspace_copy(shared_env):
    _, ws, _, ms = shared_env
    _seed(ms["u1"], "team-skill", helper=("a.md", "x"))
    S.publish_skill("u1", "team-skill", "张三")
    S.install_skill("u2", "team-skill")
    S.sync_skill_to_workspace("u2", S.resolve_skill("u2", "team-skill"))
    base = ws["u2"] / S.WS_SKILLS_DIRNAME / "team-skill"
    assert (base / "a.md").is_file()
    S.uninstall_skill("u2", "team-skill")
    assert not base.exists()


def test_restore_private_package_after_rename_and_prevent_lost_update(shared_env):
    _, _, _, ms = shared_env
    S.upload_my_skill("u1", "demo", [
        ("SKILL.md", _skill_md("demo", body="v1").encode()), ("refs/a.txt", b"old")])
    with pytest.raises(ValueError):
        S.edit_my_skill("u1", "demo", "renamed", "desc", None, "")
    assert S.get_my_skill_content("u1", "demo")["body"] == "v1"
    S.edit_my_skill("u1", "demo", "renamed", "desc", None, "v2")
    current, old = S.history("u1", "renamed", "custom")
    assert old["name"] == "demo" and current["body"] == "v2"
    with pytest.raises(FileNotFoundError):
        S.history("u2", "renamed", "custom")
    S.upload_my_skill("u1", "renamed", [("SKILL.md", _skill_md("renamed", body="v3").encode())])
    with pytest.raises(ValueError, match="已更新"):
        S.rollback("u1", "renamed", "custom", old["id"], current["digest"])
    latest = S.history("u1", "renamed", "custom")[0]
    S.rollback("u1", "renamed", "custom", old["id"], latest["digest"])
    assert S.resolve_skill("u1", "renamed").body == "v1"
    assert (ms["u1"] / "renamed/refs/a.txt").read_bytes() == b"old"
    assert S.history("u1", "renamed", "custom")[1]["body"] == "v3"
    assert S.resolve_skill("u1", "demo") is None


def test_installed_rollback_keeps_shared_unchanged(shared_env):
    _, _, installed, ms = shared_env
    _seed(ms["u1"], "weekly", body="before", helper=("template.txt", "one"))
    S.publish_skill("u1", "weekly", "Author")
    S.install_skill("u2", "weekly")
    _seed(ms["u1"], "weekly", body="after", helper=("template.txt", "two"))
    S.publish_skill("u1", "weekly", "Author")
    S.update_skill("u2", "weekly")
    current, old = S.history("u2", "weekly", "installed")
    S.rollback("u2", "weekly", "installed", old["id"], current["digest"])
    assert (installed / "u2/weekly/template.txt").read_text() == "one"
    assert S.has_skill_update("u2", "weekly")
    assert S.shared_skills()["weekly"].body == "after"
    S.uninstall_skill("u2", "weekly")
    S.install_skill("u2", "weekly")
    assert len(S.history("u2", "weekly", "installed")) == 1


def test_version_retention_and_duplicate_creation(shared_env):
    S.create_my_skill("u1", "demo", "desc", None, "initial")
    with pytest.raises(ValueError):
        S.create_my_skill("u1", "demo", "desc", None, "overwrite")
    for i in range(23):
        S.save_my_skill("u1", "demo", "desc", str(i))
    rows = S.history("u1", "demo", "custom")
    assert len(rows) == 21 and rows[-1]["body"] == "2"


def test_restore_body_only_drops_previous_workspace_helpers(shared_env):
    _, ws, _, _ = shared_env
    S.save_my_skill("u1", "demo", "desc", "body")
    S.upload_my_skill("u1", "demo", [
        ("SKILL.md", _skill_md("demo", body="with script").encode()), ("old.py", b"old")])
    S.skill_prompt_section("u1", "/demo")
    helper = ws["u1"] / S.WS_SKILLS_DIRNAME / "demo/old.py"
    assert helper.exists()
    current, old = S.history("u1", "demo", "custom")
    S.rollback("u1", "demo", "custom", old["id"], current["digest"])
    S.skill_prompt_section("u1", "/demo")
    assert not helper.exists()


def test_catalog_includes_installed_skills_after_fifty_custom_entries(shared_env):
    _, _, _, ms = shared_env
    for i in range(50):
        _seed(ms["u2"], f"demo-{i}")
    _seed(ms["u1"], "weekly")
    S.publish_skill("u1", "weekly", "author")
    S.install_skill("u2", "weekly")
    assert any(s.name == "weekly" and s.source == "installed" for s in S.list_skills("u2"))
    with pytest.raises(ValueError, match="上限"):
        S.save_my_skill("u2", "overflow", "desc", "body")
