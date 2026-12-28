"""The workspace's hidden scratch dir (config.WS_TMP_DIRNAME).

Task by-products (helper scripts, logs, downloads, browser shots) belong in
`<workspace>/.tmp` instead of the workspace root, which is the user's own file
space. These tests pin the three guarantees that make that work: the dir is
swept, it stays out of every user-facing listing, and it is created on demand.
"""
import os
import time
from pathlib import Path

import pytest

from cortex import config, files, workspace_sandbox


def test_tmp_dirname_is_hidden_and_listed_as_skipped():
    assert config.WS_TMP_DIRNAME.startswith(".")
    assert workspace_sandbox._skip_dir(config.WS_TMP_DIRNAME)
    assert config.WS_TMP_DIRNAME in files.SKIP_DIRS
    # Existing skips must survive — a set rewrite is the easy way to lose one.
    for name in ("node_modules", ".git", ".skills"):
        assert workspace_sandbox._skip_dir(name)
    assert not workspace_sandbox._skip_dir("docs")


def test_prune_removes_only_stale_entries(tmp_path: Path):
    tmp = tmp_path / config.WS_TMP_DIRNAME
    (tmp / "sub").mkdir(parents=True)
    old = time.time() - config.WS_TMP_MAX_AGE_S - 60
    for p in (tmp / "run.log", tmp / "sub" / "big.bin"):
        p.write_text("x")
        os.utime(p, (old, old))
    os.utime(tmp / "sub", (old, old))
    (tmp / "fresh.log").write_text("keep")

    assert workspace_sandbox.prune_tmp_dir(tmp_path) == 2
    assert not (tmp / "run.log").exists()
    assert not (tmp / "sub").exists()
    assert (tmp / "fresh.log").read_text() == "keep"


def test_prune_keeps_a_recently_touched_dir_and_survives_a_missing_one(tmp_path: Path):
    tmp = tmp_path / config.WS_TMP_DIRNAME
    tmp.mkdir()
    inside = tmp / "work"
    inside.mkdir()
    (inside / "out.txt").write_text("x")
    # The DIRECTORY's own mtime moves when a file is added/removed inside it,
    # so an in-progress task's folder is never swept out from under the run.
    assert workspace_sandbox.prune_tmp_dir(tmp_path) == 0
    assert (inside / "out.txt").exists()
    # No scratch dir yet (fresh workspace, or pruning before the first run).
    assert workspace_sandbox.prune_tmp_dir(tmp_path / "nope") == 0


def test_listings_hide_the_scratch_dir(tmp_path: Path, monkeypatch):
    root = tmp_path / "u1"
    (root / config.WS_TMP_DIRNAME / "deep").mkdir(parents=True)
    (root / config.WS_TMP_DIRNAME / "deep" / "a.py").write_text("x")
    (root / "report.md").write_text("x")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)

    assert [e["rel"] for e in files.list_workspace_dir("u1", ".")] == ["report.md"]
    assert files.list_workspace_rel_paths("u1") == ["report.md"]
    assert files.glob_files("u1", "*.py")["files"] == []
    # A file that exists ONLY in the scratch dir must not be greppable either.
    assert files.grep_files("u1", "import")["matches"] == []


def test_tree_walk_skips_the_scratch_dir(tmp_path: Path):
    root = tmp_path / "ws"
    (root / config.WS_TMP_DIRNAME).mkdir(parents=True)
    (root / "notes.md").write_text("x")
    names = [e["name"] for e in workspace_sandbox._walk_tree_sync(root, 4)]
    assert names == ["notes.md"]

def test_workspace_prepared_before_docker(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import Mock

    ws = workspace_sandbox
    monkeypatch.setattr(ws, "host_dir", lambda key: tmp_path)
    chown = Mock()
    monkeypatch.setattr(ws.subprocess, "run", chown)
    scratch = tmp_path / config.WS_TMP_DIRNAME
    scratch.mkdir()
    stale = scratch / "old"
    stale.touch()
    os.utime(stale, (1, 1))

    async def inspect(*args):
        assert (tmp_path / "uploads").is_dir()
        assert scratch.is_dir() and not stale.exists()
        chown.assert_called_once()
        raise RuntimeError("stop before docker")

    monkeypatch.setattr(ws, "_docker", inspect)
    with pytest.raises(RuntimeError, match="stop before docker"):
        asyncio.run(ws._ensure_run("test"))


def test_prune_preserves_recent_descendants_and_skips_linked_root(tmp_path):
    scratch = tmp_path / config.WS_TMP_DIRNAME
    folder = scratch / "work"
    folder.mkdir(parents=True)
    (folder / "fresh").touch()
    os.utime(folder, (1, 1))
    workspace_sandbox.prune_tmp_dir(tmp_path)
    assert (folder / "fresh").exists()
    other = tmp_path / "other"
    other.mkdir()
    (other / config.WS_TMP_DIRNAME).symlink_to(scratch)
    assert workspace_sandbox.prune_tmp_dir(other, -1) == 0
    assert (folder / "fresh").exists()
