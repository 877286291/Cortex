"""Unit tests for @file-reference injection (coordinator._file_reference_note)."""
from __future__ import annotations

from langchain_core.messages import HumanMessage

from cortex import files, identity
from cortex.agents import coordinator


def _note(msg_text: str) -> str:
    identity.set_identity("refuser", "Ref", True)
    return coordinator._file_reference_note([HumanMessage(content=msg_text)])


def test_ref_inlines_existing_file(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir(parents=True)
    (tmp_path / "notes" / "plan.md").write_text("hello content", encoding="utf-8")
    monkeypatch.setattr(
        files, "read_text_file",
        lambda uid, ref, *a, **k: {"content": "hello content", "path": ref})
    note = _note("帮我看看 @notes/plan.md 这个文件")
    assert "### notes/plan.md" in note
    assert "hello content" in note


def test_ref_supports_unicode_path(tmp_path, monkeypatch):
    monkeypatch.setattr(
        files, "read_text_file",
        lambda uid, ref, *a, **k: {"content": "中文内容", "path": ref})
    note = _note("参考 @笔记/方案.md 写个总结")
    assert "### 笔记/方案.md" in note
    assert "中文内容" in note


def test_ref_stops_at_punctuation(monkeypatch):
    seen: list[str] = []

    def fake(uid, ref, *a, **k):
        seen.append(ref)
        return {"content": "x", "path": ref}

    monkeypatch.setattr(files, "read_text_file", fake)
    _note("see @notes/a.md, then @notes/b.md now")
    assert seen == ["notes/a.md", "notes/b.md"]


def test_ref_missing_file_flagged(tmp_path, monkeypatch):
    def fake(uid, ref, *a, **k):
        raise FileNotFoundError("not found")

    monkeypatch.setattr(files, "read_text_file", fake)
    note = _note("看看 @nope/missing.txt")
    assert "### nope/missing.txt" in note
    assert "文件不存在或不可读" in note


def test_no_refs_returns_empty():
    assert _note("just a plain message, no refs") == ""


def test_ref_dir_lists_files_recursively(tmp_path, monkeypatch):
    (tmp_path / "docs" / "sub").mkdir(parents=True)
    (tmp_path / "docs" / "node_modules").mkdir(parents=True)
    (tmp_path / "docs" / "node_modules" / "junk.txt").write_text("x", encoding="utf-8")
    (tmp_path / "docs" / "a.md").write_text("hello", encoding="utf-8")
    (tmp_path / "docs" / "sub" / "b.md").write_text("world", encoding="utf-8")
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("看看 @docs/ 文件夹里有什么")
    assert "文件夹引用" in note
    assert "docs/a.md" in note
    assert "docs/sub/b.md" in note
    assert "node_modules" not in note


def test_ref_dir_without_trailing_slash(tmp_path, monkeypatch):
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "a.md").write_text("hello", encoding="utf-8")
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("参考 @docs 回答")
    assert "### docs/" in note
    assert "docs/a.md" in note


def test_ref_empty_dir_flagged(tmp_path, monkeypatch):
    (tmp_path / "empty").mkdir()
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("看看 @empty/")
    assert "（空文件夹）" in note


def test_ref_path_with_spaces(tmp_path, monkeypatch):
    (tmp_path / "案例八 （练习案例）大理石板材").mkdir(parents=True)
    (tmp_path / "案例八 （练习案例）大理石板材" / "D1.txt").write_text("d1 内容", encoding="utf-8")
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("帮我看看 @案例八 （练习案例）大理石板材/D1.txt 谢谢")
    assert "### 案例八 （练习案例）大理石板材/D1.txt" in note
    assert "d1 内容" in note


def test_ref_path_with_stray_space(tmp_path, monkeypatch):
    # the user typed one extra space inside the folder name
    (tmp_path / "案例八 （练习案例）大理石板材").mkdir(parents=True)
    (tmp_path / "案例八 （练习案例）大理石板材" / "D1.txt").write_text("d1 内容", encoding="utf-8")
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("看 @案例八 （练习案例） 大理石板材/D1.txt")
    assert "### 案例八 （练习案例）大理石板材/D1.txt" in note
    assert "d1 内容" in note


def test_ref_folder_with_spaces(tmp_path, monkeypatch):
    (tmp_path / "案例八 （练习案例）大理石板材").mkdir(parents=True)
    (tmp_path / "案例八 （练习案例）大理石板材" / "D1.txt").write_text("x", encoding="utf-8")
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    note = _note("看看 @案例八 （练习案例）大理石板材/ 里有什么")
    assert "文件夹引用" in note
    assert "案例八 （练习案例）大理石板材/D1.txt" in note


def test_only_current_refs_use_inline_budget(tmp_path, monkeypatch):
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    old = HumanMessage(content=" ".join(f"@old{i}.txt" for i in range(5)))
    body = "\n".join(f"    line {n}" for n in range(15))
    (tmp_path / "current.txt").write_text(body)
    latest = HumanMessage(content="请阅读 @current.txt 和 @current.txt")
    note = coordinator._file_reference_note([old, latest])
    assert "old0.txt" not in note
    assert note.count("### current.txt") == 1
    assert note.endswith(body)

    def unexpected_walk(*args):
        raise AssertionError("no workspace scan for a plain follow-up")

    monkeypatch.setattr(files, "list_workspace_rel_paths", unexpected_walk)
    assert coordinator._file_reference_note([old, latest, HumanMessage(content="谢谢")]) == ""


def test_binary_reference_explains_missing_content(tmp_path, monkeypatch):
    monkeypatch.setattr(files, "workspace_root", lambda uid: tmp_path)
    (tmp_path / "data.bin").write_bytes(b"\x00binary")
    assert "二进制文件" in _note("@data.bin")
