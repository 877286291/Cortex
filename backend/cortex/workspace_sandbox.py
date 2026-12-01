"""Per-user Docker workspace sandbox (mirrors src/workspace/workspace.ts).

Each user gets one long-lived container (``cortex-ws-<userId>``) whose
``/home/workspace`` is a bind mount to a host dir that survives recreation.
Commands run *inside* that container. The container is the isolation boundary;
userId is strictly sanitized before use.
"""
from __future__ import annotations

import asyncio
import os
import re
import shlex
import subprocess
import time
from pathlib import Path

from . import config

WORKDIR = config.WS_WORKDIR
WS_USER = config.WS_USER
WS_UID = config.WS_UID
DEFAULT_TIMEOUT_MS = 20_000
MAX_TIMEOUT_MS = 60_000
MAX_BUFFER = 1024 * 1024
TRUNCATE_AT = 4_000
IMAGE_LABEL = "cortex.workspace-image"
SPEC_LABEL = "cortex.workspace-spec"


class WorkspaceError(Exception):
    pass


def sanitize_user_id(raw: str) -> str:
    s = (raw or "").strip().lower()
    if not s or len(s) > 32 or not re.fullmatch(r"[a-z0-9._-]+", s):
        raise WorkspaceError("invalid user id")
    return s


def container_name(user_id: str) -> str:
    return f"cortex-ws-{user_id}"


def host_dir(user_id: str) -> Path:
    return config.WORKSPACE_BASE / user_id


# ── Per-user storage cap ────────────────────────────────────────────────────
# The host storage driver (overlayfs on ext4) can't cap a container's size,
# so we measure it: the host workspace dir (the bind mount) plus the
# container's writable layer (docker ps -s). Best-effort — a probe failure
# counts as 0 so a measurement glitch never blocks work. Cached briefly so
# back-to-back execs don't run du every time.
_storage_cache: dict[str, tuple[float, int]] = {}
_STORAGE_CACHE_TTL_S = 10.0


def _parse_docker_size(s: str) -> int:
    """Parse docker human sizes: '12.3MB (virtual 1.2GB)' -> 12.3MB bytes."""
    m = re.match(r"([\d.]+)([BKMGT]?)\s*B?", s.strip())
    if not m:
        return 0
    val = float(m.group(1))
    mult = {"": 1, "B": 1, "K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4}
    return int(val * mult[m.group(2).upper()])


async def _workspace_storage_bytes(user_id: str) -> int:
    """Approximate total user storage in bytes (host dir + writable layer)."""
    now = time.monotonic()
    hit = _storage_cache.get(user_id)
    if hit and now - hit[0] < _STORAGE_CACHE_TTL_S:
        return hit[1]
    total = 0
    directory = host_dir(user_id)
    if directory.exists():
        try:
            proc = await asyncio.create_subprocess_exec(
                "du", "-sB1", str(directory),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
            total += int(out.decode().split()[0])
        except Exception:
            pass
    name = container_name(user_id)
    try:
        r = await _docker(["ps", "-s", "--filter", f"name={name}", "--format", "{{.Size}}"],
                          timeout=15)
        if r["exit"] == 0 and r["stdout"].strip():
            total += _parse_docker_size(r["stdout"].strip().splitlines()[0])
    except Exception:
        pass
    _storage_cache[user_id] = (now, total)
    return total


async def _enforce_storage_limit(user_id: str, extra_bytes: int = 0) -> None:
    """Raise WorkspaceError if the user is at/past the storage cap."""
    limit = config.WS_STORAGE_LIMIT_BYTES
    if limit <= 0:
        return
    total = await _workspace_storage_bytes(user_id)
    if total + extra_bytes > limit:
        gb = limit / 1024 ** 3
        raise WorkspaceError(
            f"工作区存储已达上限（{gb:.0f}GB，当前约 {total / 1024 ** 3:.1f}GB），"
            f"请删除一些文件后再试。")


def _truncate(s: str) -> str:
    if len(s) <= TRUNCATE_AT:
        return s
    return f"{s[:TRUNCATE_AT]}\n…(输出过长，已截断：共 {len(s)} 字符)"


async def _docker(args: list[str], timeout: float = 60, max_buffer: int = 4 * 1024 * 1024) -> dict:
    """Run the docker CLI (arg list, no shell). Returns stdout/stderr/exit."""
    cmd = ["docker", *args]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return {"stdout": "", "stderr": f"docker timed out after {timeout}s", "exit": 124}
        return {
            "stdout": out[:max_buffer].decode("utf8", "replace"),
            "stderr": err.decode("utf8", "replace"),
            "exit": proc.returncode or 0,
        }
    except FileNotFoundError:
        return {"stdout": "", "stderr": "docker CLI not found", "exit": 127}


async def _docker_exec(name: str, args: list[str], *, user=None, workdir=None,
                       timeout: float = 30, max_buffer: int = 4 * 1024 * 1024) -> dict:
    final = ["exec"]
    if user:
        final += ["-u", user]
    if workdir:
        final += ["-w", workdir]
    final += [name, *args]
    return await _docker(final, timeout=timeout, max_buffer=max_buffer)


async def _docker_build() -> dict:
    if config.WS_IMAGE:
        return {"exit": 0, "stderr": ""}
    args = ["build", "-f", str(config.WORKSPACE_DOCKERFILE), "-t", config.WS_IMAGE]
    apt_mirror = os.environ.get("CORTEX_WS_APT_MIRROR")
    if apt_mirror:
        args += ["--build-arg", f"APT_MIRROR={apt_mirror}"]
    pip_index = os.environ.get("CORTEX_WS_PIP_INDEX")
    if pip_index:
        args += ["--build-arg", f"PIP_INDEX_URL={pip_index}"]
    args += [str(config.WORKSPACE_DOCKERFILE.parent)]
    return await _docker(args, timeout=600, max_buffer=8 * 1024 * 1024)


async def _container_image_version(name: str) -> str | None:
    r = await _docker(["inspect", "--format", f'{{index .Config.Labels "{IMAGE_LABEL}"}}', name])
    if r["exit"] != 0:
        return None
    return r["stdout"].strip() or None


async def _container_spec_version(name: str) -> str | None:
    r = await _docker(["inspect", "--format", f'{{index .Config.Labels "{SPEC_LABEL} }}', name])
    if r["exit"] != 0:
        return None
    return r["stdout"].strip() or None


async def _container_bind_source(name: str) -> str | None:
    fmt = '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}\n{{end}}{{end}}'
    r = await _docker(["inspect", "--format", fmt, name])
    if r["exit"] != 0:
        return None
    s = r["stdout"].strip()
    return s or None


_image_cache: dict[str, asyncio.Task] = {}


async def _ensure_image() -> None:
    key = config.WS_IMAGE
    t = _image_cache.get(key)
    if t:
        await t
        return
    async def run():
        present = await _docker(["image", "inspect", config.WS_IMAGE])
        if present["exit"] == 0:
            return
        if config.WS_IMAGE:
            pull = await _docker(["pull", config.WS_IMAGE], timeout=300)
            if pull["exit"] != 0:
                raise WorkspaceError(f"failed to pull {config.WS_IMAGE}: {pull['stderr']}")
            return
        b = await _docker_build()
        if b["exit"] != 0:
            raise WorkspaceError(f"failed to build image: {b['stderr']}")
    t = asyncio.create_task(run())
    _image_cache[key] = t
    try:
        await t
    except Exception:
        _image_cache.pop(key, None)
        raise


async def _create_container(name: str, directory: Path) -> None:
    create = await _docker([
        "run", "-d", "--name", name,
        "--label", f"{IMAGE_LABEL}={config.WS_IMAGE_VERSION}",
        "--label", f"{SPEC_LABEL}={config.WS_CONTAINER_SPEC}",
        # Resource limits: a user's (approved) command must not take down the
        # host. Memory/CPU/PIDs cap the container; total storage (workspace
        # dir + writable layer) is enforced app-side (see
        # _enforce_storage_limit) because this host's storage driver can't set
        # per-container size.
        "--memory", config.WS_MEMORY_LIMIT,
        "--memory-swap", config.WS_MEMORY_SWAP,
        "--cpus", str(config.WS_CPU_LIMIT),
        "--pids-limit", str(config.WS_PIDS_LIMIT),
        "-v", f"{directory}:{WORKDIR}",
        "-w", WORKDIR,
        "-e", "HOME=/home/workspace",
        "--restart", "unless-stopped",
        config.WS_IMAGE, "sh", "-c", "sleep infinity",
    ], timeout=120)
    if create["exit"] != 0:
        raise WorkspaceError(f"failed to create workspace: {create['stderr']}")


async def _rebuild_container(name: str, directory: Path) -> None:
    await _docker(["stop", name], timeout=30)
    rm = await _docker(["rm", name], timeout=30)
    if rm["exit"] != 0:
        raise WorkspaceError(f"failed to remove old workspace container: {rm['stderr']}")
    await _create_container(name, directory)


async def _list_workspace_container_names() -> list[str]:
    r = await _docker(["ps", "-a", "--filter", "name=cortex-ws-", "--format", "{{.Names}}"])
    if r["exit"] != 0:
        return []
    return [s.strip() for s in r["stdout"].splitlines() if s.strip()]


_ensure_cache: dict[str, asyncio.Task] = {}


async def _migrate_workspace_user(name: str) -> None:
    check = await _docker_exec(name, ["id", "-u", WS_USER])
    if check["exit"] == 0 and check["stdout"].strip() == WS_UID:
        return
    script = f"id -u {WS_USER} >/dev/null 2>&1 || useradd -d {WORKDIR} -u {WS_UID} {WS_USER}; chown {WS_UID}:{WS_UID} {WORKDIR}; chmod 755 {WORKDIR}"
    setup = await _docker_exec(name, ["sh", "-c", script])
    if setup["exit"] != 0:
        print(f"[workspace] migrateWorkspaceUser failed on {name}: {setup['stderr']}")


async def _rebuild_if_stale(name: str, directory: Path, target: str) -> bool:
    ver = await _container_image_version(name)
    spec = await _container_spec_version(name)
    if ver == target and spec == config.WS_CONTAINER_SPEC:
        return False
    bind = await _container_bind_source(name)
    if bind != str(directory):
        print(f"[workspace] rebuild skipped for {name}: bind {bind or 'missing'} != expected {directory}")
        return False
    await _ensure_image()
    await _rebuild_container(name, directory)
    await _migrate_workspace_user(name)
    return True


async def ensure_workspace(user_id: str) -> None:
    """Ensure the user's container exists on the current image and is running."""
    key = sanitize_user_id(user_id)
    t = _ensure_cache.get(key)
    if t:
        await t
        return

    async def run():
        name = container_name(key)
        directory = host_dir(key)
        (directory / "uploads").mkdir(parents=True, exist_ok=True)
        try:
            subprocess.run(["chown", "-R", f"{WS_UID}:{WS_UID}", str(directory)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        except Exception:
            pass
        exists = await _docker(["inspect", name])
        if exists["exit"] != 0:
            await _ensure_image()
            await _create_container(name, directory)
            await _migrate_workspace_user(name)
            return
        stale = await _rebuild_if_stale(name, directory, config.WS_IMAGE_VERSION)
        if not stale:
            running = (await _docker(["inspect", "--format", "{{.State.Running}}", name]))["stdout"].strip() == "true"
            if not running:
                started = await _docker(["start", name], timeout=30)
                if started["exit"] != 0:
                    raise WorkspaceError(f"failed to start workspace: {started['stderr']}")
            await _migrate_workspace_user(name)

    t = asyncio.create_task(run())
    _ensure_cache[key] = t
    try:
        await t
    except Exception:
        _ensure_cache.pop(key, None)
        raise


async def upgrade_workspace(user_id: str, dry_run: bool = False) -> dict:
    key = sanitize_user_id(user_id)
    name = container_name(key)
    directory = host_dir(key)
    ver = await _container_image_version(name)
    if dry_run:
        bind = await _container_bind_source(name)
        return {"user": key, "from": ver, "to": config.WS_IMAGE_VERSION,
                "rebuilt": False,
                "skipped": None if bind == str(directory) else f"bind {bind or 'missing'} != expected {directory}"}
    rebuilt = await _rebuild_if_stale(name, directory, config.WS_IMAGE_VERSION)
    if rebuilt:
        (directory / "uploads").mkdir(parents=True, exist_ok=True)
    return {"user": key, "from": ver, "to": config.WS_IMAGE_VERSION, "rebuilt": rebuilt, "skipped": None}


async def upgrade_all_workspaces(dry_run: bool = False) -> list[dict]:
    names = await _list_workspace_container_names()
    out = []
    for name in names:
        user = name[len("cortex-ws-"):] if name.startswith("cortex-ws-") else name
        try:
            out.append(await upgrade_workspace(user, dry_run=dry_run))
        except Exception as e:
            out.append({"user": user, "from": None, "to": config.WS_IMAGE_VERSION,
                        "rebuilt": False, "error": str(e)})
    return out


async def exec_in_workspace(user_id: str, command: str, timeout_ms: int = DEFAULT_TIMEOUT_MS) -> dict:
    key = sanitize_user_id(user_id)
    command = (command or "").strip()
    if not command:
        raise WorkspaceError("empty command")
    await ensure_workspace(key)
    name = container_name(key)
    await _enforce_storage_limit(key)
    t = min(timeout_ms or DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
    secs = max(1, round(t / 1000))
    started = asyncio.get_event_loop().time()
    res = await _docker_exec(
        name, ["timeout", str(secs), "bash", "-lc", command],
        user=WS_USER, workdir=WORKDIR, timeout=t / 1000 + 5, max_buffer=MAX_BUFFER,
    )
    timed_out = res["exit"] == 124
    import time
    duration_ms = int((time.monotonic() - started) * 1000)
    stderr = res["stderr"]
    if timed_out and not stderr:
        stderr = f"command timed out after {t}ms"
    return {
        "command": command,
        "exitCode": None if timed_out else res["exit"],
        "stdout": _truncate(res["stdout"]),
        "stderr": _truncate(stderr or res["stderr"]),
        "timedOut": timed_out,
        "durationMs": duration_ms,
    }


def sanitize_filename(name: str) -> str:
    base = os.path.basename((name or "").replace("\\", "/")).strip()
    clean = re.sub(r"[^a-zA-Z0-9._-]", "_", base)
    if not clean or clean in (".", ".."):
        raise WorkspaceError("invalid filename")
    return clean


async def upload_file(user_id: str, filename: str, data: bytes) -> dict:
    key = sanitize_user_id(user_id)
    await ensure_workspace(key)
    await _enforce_storage_limit(key, len(data))
    safe = sanitize_filename(filename)
    dest = host_dir(key) / "uploads" / safe
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    return {"path": f"uploads/{safe}"}


def clean_rel_path(rel: str) -> str:
    """Normalize a workspace-relative path ('/'-separated) and validate it.

    Accepts the relative paths browsers send for folder uploads (e.g.
    ``myproject/src/app.py``). Rejects absolute paths, ``..`` escapes and
    unsafe segments; dotfiles (``.env``) are allowed, matching what the
    agent's file tools may already have in the workspace.
    """
    s = (rel or "").replace("\\", "/").strip().lstrip("/")
    parts: list[str] = []
    for p in s.split("/"):
        if p in ("", "."):
            continue
        if p == ".." or len(p) > 255 or any(ord(c) < 32 or c == ":" for c in p):
            raise WorkspaceError("invalid path")
        parts.append(p)
    return "/".join(parts)


async def upload_files(user_id: str, entries: list[tuple[str, bytes]], dest_dir: str = "") -> dict:
    """Upload multiple files into the workspace, preserving folder structure.

    ``entries`` is a list of ``(relative_path, data)`` pairs where each path is
    '/'-separated and relative (folder uploads keep their subfolders).
    ``dest_dir`` is the workspace-relative target directory ("" = root).
    Existing files are overwritten, like a file-manager copy.
    Returns ``{"paths": [rel, ...], "bytes": n}``.
    """
    key = sanitize_user_id(user_id)
    if not entries:
        raise WorkspaceError("no files")
    if len(entries) > 2000:
        raise WorkspaceError("too many files (max 2000 per upload)")
    dest = clean_rel_path(dest_dir)
    await ensure_workspace(key)
    total = sum(len(data) for _, data in entries)
    await _enforce_storage_limit(key, total)
    root = host_dir(key)
    base = root / dest
    written: list[str] = []
    targets: list[Path] = []
    new_dirs: set[Path] = {base}
    for rel, data in entries:
        clean = clean_rel_path(rel)
        if not clean:
            continue
        target = base / clean
        new_dirs.add(target.parent)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        targets.append(target)
        written.append(f"{dest}/{clean}" if dest else clean)
    # Host-side writes are root-owned; hand the written files and any new
    # directories to the workspace user so the agent (which runs as wsuser
    # inside the container) can edit them.
    if targets:
        chown_args = [str(p) for p in sorted(new_dirs)] + [str(t) for t in targets]
        try:
            subprocess.run(["chown", f"{WS_UID}:{WS_UID}", *chown_args],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
        except Exception:
            pass
    return {"paths": written, "bytes": total}


async def list_files(user_id: str) -> list[dict]:
    key = sanitize_user_id(user_id)
    up = host_dir(key) / "uploads"
    try:
        entries = sorted(up.iterdir())
    except OSError:
        return []
    out = []
    for e in entries:
        if e.is_file():
            out.append({"name": e.name, "size": e.stat().st_size})
    return out


TREE_MAX_DEPTH = 4
TREE_MAX_ENTRIES = 200
FILE_READ_MAX = 200 * 1024


def _skip_dir(name: str) -> bool:
    return name in {"node_modules", ".git", ".cache", ".npm", ".local"}


async def list_tree(user_id: str, depth: int = TREE_MAX_DEPTH) -> dict:
    key = sanitize_user_id(user_id)
    root = host_dir(key)
    (root / "uploads").mkdir(parents=True, exist_ok=True)
    depth = min(depth or TREE_MAX_DEPTH, 8)
    return {"dir": "/", "tree": await _walk_tree(root, depth)}


async def _walk_tree(abs_dir: Path, depth: int) -> list[dict]:
    try:
        entries = sorted(abs_dir.iterdir(), key=lambda e: e.name)
    except OSError:
        return []
    out = []
    for e in entries:
        if e.name in (".", "..") or len(out) >= TREE_MAX_ENTRIES:
            continue
        if e.is_dir():
            if _skip_dir(e.name):
                continue
            children = await _walk_tree(e, depth - 1) if depth > 1 else []
            out.append({"name": e.name, "type": "dir",
                        "expanded": depth > 1 and bool(children), "children": children})
        elif e.is_file():
            out.append({"name": e.name, "type": "file", "size": e.stat().st_size})
    return out


async def read_workspace_file(user_id: str, rel_path: str) -> dict:
    key = sanitize_user_id(user_id)
    root = host_dir(key)
    rel = rel_path or ""
    abs_path = (root / rel.lstrip("/")).resolve()
    if abs_path != root.resolve() and root.resolve() not in abs_path.parents:
        raise WorkspaceError("bad path")
    if not abs_path.is_file():
        raise WorkspaceError("not found")
    size = abs_path.stat().st_size
    if size > FILE_READ_MAX:
        return {"path": rel_path, "size": size, "notice": f"文件较大（{size} 字节），暂不预览"}
    data = abs_path.read_bytes()
    # Preview only supports text: reject binaries (null bytes) and anything
    # that is not valid UTF-8 (catches null-free binaries like some
    # compressed/archived payloads, which would otherwise render as mojibake).
    if b"\x00" in data:
        return {"path": rel_path, "size": size, "notice": "二进制文件，暂不预览"}
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return {"path": rel_path, "size": size, "notice": "二进制文件，暂不预览"}
    return {"path": rel_path, "size": size, "content": text}
