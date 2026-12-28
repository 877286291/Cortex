"""Per-user Docker workspace sandbox (mirrors src/workspace/workspace.ts).

Each user gets one long-lived container (``cortex-ws-<userId>``) whose
``/home/workspace`` is a bind mount to a host dir that survives recreation.
Commands run *inside* that container. The container is the isolation boundary;
userId is strictly sanitized before use.
"""
from __future__ import annotations

import asyncio
import os
import stat
import re
import shlex
import subprocess
import time
import uuid
from pathlib import Path
from typing import Callable

from . import artifacts, config, projects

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
    if s in {".", ".."} or not (projects.valid_key(s) or re.fullmatch(r"[a-z0-9._-]{1,32}", s)):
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
# counts as 0 so a measurement glitch never blocks work.
#
# The measurement (a full `du` over the workspace + `docker ps -s`) is kept
# OFF the command hot path: it refreshes in a background task at most once
# per _STORAGE_REFRESH_TTL_S, and enforcement reads the latest cached
# estimate, which may be up to that TTL stale.
_storage_cache: dict[str, tuple[float, int]] = {}
_storage_refresh: dict[str, asyncio.Task] = {}
_STORAGE_REFRESH_TTL_S = 30.0


def _parse_docker_size(s: str) -> int:
    """Parse docker human sizes: '12.3MB (virtual 1.2GB)' -> 12.3MB bytes."""
    m = re.match(r"([\d.]+)([BKMGT]?)\s*B?", s.strip())
    if not m:
        return 0
    val = float(m.group(1))
    mult = {"": 1, "B": 1, "K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4}
    return int(val * mult[m.group(2).upper()])


async def _measure_workspace_bytes(user_id: str) -> int:
    """Approximate total user storage in bytes (host dir + writable layer)."""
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
    _storage_cache[user_id] = (time.monotonic(), total)
    return total


def _refresh_storage(user_id: str) -> None:
    """Kick off a background size refresh if the cached estimate is stale.

    Fire-and-forget: never awaited by callers, so the (potentially slow) du
    can't delay a command. A refresh already in flight is reused.
    """
    now = time.monotonic()
    hit = _storage_cache.get(user_id)
    if hit and now - hit[0] < _STORAGE_REFRESH_TTL_S:
        return
    t = _storage_refresh.get(user_id)
    if t is not None and not t.done():
        return
    task = asyncio.create_task(_measure_workspace_bytes(user_id))
    _storage_refresh[user_id] = task
    task.add_done_callback(lambda _t, k=user_id: _storage_refresh.pop(k, None))


async def _enforce_storage_limit(user_id: str, extra_bytes: int = 0) -> None:
    """Raise WorkspaceError if the user is at/past the storage cap.

    Non-blocking: the size estimate may be up to _STORAGE_REFRESH_TTL_S stale,
    and a user with no estimate yet is treated as 0 bytes used.
    """
    limit = config.WS_STORAGE_LIMIT_BYTES
    if limit <= 0:
        return
    _refresh_storage(user_id)
    hit = _storage_cache.get(user_id)
    total = hit[1] if hit else 0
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


def prune_tmp_dir(directory: Path, max_age_s: float | None = None) -> int:
    """Remove stale scratch entries without following links or deleting fresh descendants."""
    cutoff = time.time() - (config.WS_TMP_MAX_AGE_S if max_age_s is None else max_age_s)
    flags = os.O_DIRECTORY | os.O_NOFOLLOW

    def sweep(fd: int) -> int:
        removed = 0
        for name in os.listdir(fd):
            try:
                entry = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if entry.st_mtime >= cutoff:
                    continue
                if stat.S_ISDIR(entry.st_mode):
                    child = os.open(name, flags, dir_fd=fd)
                    try:
                        sweep(child)
                    finally:
                        os.close(child)
                    # rmdir only succeeds if no fresh entries remain.
                    os.rmdir(name, dir_fd=fd)
                else:
                    os.unlink(name, dir_fd=fd)
                removed += 1
            except OSError:
                continue
        return removed

    try:
        fd = os.open(directory / config.WS_TMP_DIRNAME, flags)
        try:
            return sweep(fd)
        finally:
            os.close(fd)
    except OSError:
        return 0


async def _ensure_run(key: str) -> None:
    name = container_name(key)
    directory = host_dir(key)
    # The ownership check can take up to 30s on a large workspace — run it in
    # a worker thread or it stalls the whole event loop (every SSE stream)
    # during the user's first request after a backend restart.
    def _prep_dir() -> None:
        (directory / "uploads").mkdir(parents=True, exist_ok=True)
        # Scratch space exists from the first run so the agent's `> .tmp/x.log`
        # never fails on a missing dir; stale leftovers are swept here.
        (directory / config.WS_TMP_DIRNAME).mkdir(parents=True, exist_ok=True)
        prune_tmp_dir(directory)
        try:
            # A no-op chown still changes ctime, invalidating indexed project
            # documents on every restart. Repair only mismatches, never follow links.
            subprocess.run(["find", str(directory), "(", "!", "-uid", WS_UID,
                            "-o", "!", "-gid", WS_UID, ")", "-exec", "chown",
                            "-h", f"{WS_UID}:{WS_UID}", "{}", "+"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        except Exception:
            pass
    await asyncio.to_thread(_prep_dir)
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


async def ensure_workspace(user_id: str) -> None:
    """Ensure the user's container exists on the current image and is running."""
    key = sanitize_user_id(user_id)
    for _ in range(3):
        t = _ensure_cache.get(key)
        if t is not None and t.cancelled():
            # Poisoned cache entry: in py3.10, cancelling a task that is
            # awaiting T1 also cancels T1 itself (Task.cancel() cancels the
            # _fut_waiter) — e.g. a client disconnecting mid-ensure. Drop the
            # dead task and retry fresh so one aborted caller can't brick
            # every later request for this user.
            if _ensure_cache.get(key) is t:
                _ensure_cache.pop(key, None)
            continue
        if t is None:
            t = asyncio.create_task(_ensure_run(key))
            _ensure_cache[key] = t
        try:
            # shield: if THIS caller is cancelled (client disconnect), the
            # shared ensure task keeps running and stays valid for later
            # callers instead of dying with us.
            await asyncio.shield(t)
        except Exception:
            if _ensure_cache.get(key) is t:
                _ensure_cache.pop(key, None)
            raise
        return
    raise WorkspaceError("工作区正在准备中，请稍后重试")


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


# ── Persistent per-user shell session ──────────────────────────────────────
# One long-lived `bash -l` inside the container per user (docker exec -i),
# replacing the old fresh `docker exec ... bash -lc` spawn per command
# (~100ms of docker-CLI+shell startup saved on every command, and cwd/env —
# `cd`, `export` — now persist across commands like a real terminal).
#
# Commands are fed to the session's stdin one at a time, each wrapped as:
#
#   timeout -k 3 <secs> bash -c '<cmd>; <record state>' </dev/null
#   ; __cortex_rc=$?; <adopt child's cwd+env>; echo <sentinel>:${__cortex_rc}
#
# The wrapper guarantees: the command can't consume the session's stdin
# (</dev/null — `cat`/`read` behave as they did before), it is killed after
# <secs> (KILL 3s later if it ignores TERM — the timeout keeps running even
# after the session is torn down, so orphans are self-cleaning), and its
# exit code comes back on a per-command sentinel line (a uuid nonce makes
# collisions impossible).
#
# State persistence: the child records its final cwd and exported env
# (export -p, atomic rename) in /tmp after running; the session shell then
# `cd`s there and sources the env before echoing the sentinel — so
# `cd`/`export` persist across commands like a real terminal. `unset` does
# not propagate back. Background jobs started with `&` outlive the command
# and their output may bleed into the next command's stream — a known
# trade-off of a shared session, same as a real terminal.
_STATE_CWD_FILE = "/tmp/.cortex_cwd"
_STATE_ENV_FILE = "/tmp/.cortex_env"
_STATE_ENV_TMP = "/tmp/.cortex_env.tmp"

class _SessionLost(Exception):
    """The persistent shell process died mid-command."""


class _ShellSession:
    def __init__(self, name: str):
        self.name = name
        self.proc: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._stderr_buf = bytearray()
        self._lock = asyncio.Lock()

    def _alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def _spawn(self) -> None:
        if self._alive():
            return
        self.proc = None
        if self._stderr_task:
            self._stderr_task.cancel()
            self._stderr_task = None
        self._stderr_buf.clear()
        self.proc = await asyncio.create_subprocess_exec(
            "docker", "exec", "-i", "-u", WS_USER, "-w", WORKDIR, self.name, "bash", "-l",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        self._stderr_task = asyncio.create_task(self._drain_stderr())

    async def _drain_stderr(self) -> None:
        """Keep the stderr pipe drained for the session's whole lifetime."""
        assert self.proc is not None
        while True:
            try:
                data = await self.proc.stderr.read(64 * 1024)
            except Exception:
                return
            if not data:
                return
            room = MAX_BUFFER - len(self._stderr_buf)
            if room > 0:
                self._stderr_buf.extend(data[:room])

    async def _teardown(self) -> None:
        """Kill the session process (abort / overruns / death); respawned on demand."""
        if self._stderr_task:
            self._stderr_task.cancel()
            self._stderr_task = None
        self._stderr_buf.clear()
        proc, self.proc = self.proc, None
        if proc is not None and proc.returncode is None:
            try:
                if proc.stdin and not proc.stdin.is_closing():
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=5)
            except Exception:
                pass

    async def run(self, command: str, secs: int,
                  on_chunk: Callable[[str, str], None] | None = None) -> dict:
        """Run one command in the session. Returns {stdout, stderr, exit}."""
        async with self._lock:
            await self._spawn()
            assert self.proc is not None
            loop = asyncio.get_running_loop()
            sentinel = "__cortex_end_" + uuid.uuid4().hex[:12] + "__"
            # Child: run the command, then record its final cwd + exported env
            # so the session can adopt them (skipped if the child is killed).
            # `CORTEX_TMP` is the workspace's hidden scratch dir — created here
            # (not just at ensure time) because the container can be recreated
            # and because a command may run before any host-side ensure. The
            # path is ABSOLUTE on purpose: the session adopts the previous
            # command's `cd`, so `$PWD` could be a subdirectory, and a relative
            # mkdir would scatter a `.tmp` into every directory the agent visits.
            # `exit $__cortex_cmd_rc` matters: without it `bash -c` returns the
            # status of the LAST statement — the state-recording tail — so every
            # command reported exitCode 0, and the model could not tell a failed
            # build/test from a passing one.
            child_script = (
                f'mkdir -p "{WORKDIR}/{config.WS_TMP_DIRNAME}" 2>/dev/null; '
                f'export CORTEX_TMP="{WORKDIR}/{config.WS_TMP_DIRNAME}"; '
                f"{command}; __cortex_cmd_rc=$?; pwd > {_STATE_CWD_FILE} 2>/dev/null; "
                f"export -p > {_STATE_ENV_TMP} 2>/dev/null && mv {_STATE_ENV_TMP} {_STATE_ENV_FILE} 2>/dev/null; "
                f"exit $__cortex_cmd_rc"
            )
            # Session: capture rc, adopt the child's state, clean up, echo sentinel.
            wrapper = (
                f"timeout -k 3 {secs} bash -c {shlex.quote(child_script)} </dev/null"
                f"; __cortex_rc=$?; "
                f"[ -f {_STATE_CWD_FILE} ] && cd \"$(cat {_STATE_CWD_FILE})\" 2>/dev/null; "
                f"[ -f {_STATE_ENV_FILE} ] && . {_STATE_ENV_FILE} 2>/dev/null; "
                f"rm -f {_STATE_CWD_FILE} {_STATE_ENV_FILE} 2>/dev/null; "
                f"echo {sentinel}:${{__cortex_rc}}"
            )
            try:
                self.proc.stdin.write(wrapper.encode("utf-8", "replace") + b"\n")
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError) as e:
                # The session died between _spawn() and the write (docker exec
                # dropped, container restarted). Route it through _SessionLost
                # so the caller reports "工作区会话中断" instead of leaking a
                # raw BrokenPipeError into the model's tool result.
                await self._teardown()
                raise _SessionLost() from e

            out = bytearray()
            deadline = loop.time() + secs + 15
            # Neutral default: the wrapper ALWAYS reports the command's own exit
            # code (124 included, from `timeout` itself), so an unparseable
            # sentinel tail must not masquerade as a timeout.
            rc = 0
            while True:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    await self._teardown()
                    raise WorkspaceError(f"command timed out after {secs * 1000}ms")
                try:
                    raw = await asyncio.wait_for(self.proc.stdout.readline(), timeout=remaining)
                except asyncio.TimeoutError:
                    await self._teardown()
                    raise WorkspaceError(f"command timed out after {secs * 1000}ms")
                if not raw:
                    # Session pipe closed — the exec process died (container
                    # restart, docker hiccup). Next command respawns.
                    await self._teardown()
                    raise _SessionLost()
                idx = raw.find(sentinel.encode("utf-8"))
                if idx == -1:
                    room = MAX_BUFFER - len(out)
                    if room > 0:
                        chunk = raw[:room]
                        out.extend(chunk)
                        if on_chunk and chunk:
                            on_chunk("out", chunk.decode("utf-8", "replace"))
                    continue
                # Sentinel hit. Bytes before it are the tail of the command's
                # output — only present when it didn't end with a newline.
                head = raw[:idx]
                if head:
                    room = MAX_BUFFER - len(out)
                    if room > 0:
                        chunk = head[:room]
                        out.extend(chunk)
                        if on_chunk and chunk:
                            on_chunk("out", chunk.decode("utf-8", "replace"))
                tail = raw[idx + len(sentinel):].strip()
                if tail.startswith(b":"):
                    try:
                        rc = int(tail[1:].strip())
                    except ValueError:
                        rc = 0
                break
            # Give in-flight stderr bytes a moment to reach the buffer.
            for _ in range(5):
                await asyncio.sleep(0.002)
            stderr = bytes(self._stderr_buf).decode("utf-8", "replace")
            self._stderr_buf.clear()
            if not self._alive():
                await self._teardown()
            return {"stdout": out.decode("utf-8", "replace"), "stderr": stderr, "exit": rc}


_sessions: dict[str, _ShellSession] = {}


def _get_session(user_id: str) -> _ShellSession:
    key = sanitize_user_id(user_id)
    s = _sessions.get(key)
    if s is None:
        s = _ShellSession(container_name(key))
        _sessions[key] = s
    return s


async def close_session(user_id: str) -> None:
    """Kill a user's persistent shell (used when an exec is aborted mid-run)."""
    try:
        s = _sessions.get(sanitize_user_id(user_id))
    except WorkspaceError:
        return
    if s is not None:
        async with s._lock:
            await s._teardown()


async def exec_in_workspace(user_id: str, command: str, timeout_ms: int = DEFAULT_TIMEOUT_MS,
                            on_chunk: Callable[[str, str], None] | None = None) -> dict:
    key = sanitize_user_id(user_id)
    command = (command or "").strip()
    if not command:
        raise WorkspaceError("empty command")
    await ensure_workspace(key)
    await _enforce_storage_limit(key)
    t = min(timeout_ms or DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
    secs = max(1, round(t / 1000))
    session = _get_session(key)
    started = time.monotonic()
    try:
        res = await session.run(command, secs, on_chunk=on_chunk)
    except _SessionLost:
        res = {"stdout": "", "stderr": "工作区会话中断，请重试", "exit": 1}
    duration_ms = int((time.monotonic() - started) * 1000)
    timed_out = res["exit"] == 124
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
    clean = re.sub(r"[^\w. -]", "_", base)
    if not clean or clean in (".", ".."):
        raise WorkspaceError("invalid filename")
    return clean


def _chown_ws(paths: list[Path]) -> None:
    """Hand workspace files/dirs to the container's wsuser (best-effort).

    Host-side writes are root-owned; the agent runs as wsuser inside the
    container, so without this an uploaded file cannot be edited or deleted by
    the very tools that are supposed to work on it. Blocking — call via
    ``asyncio.to_thread`` (chown over many files can take seconds).
    """
    try:
        subprocess.run(["chown", f"{WS_UID}:{WS_UID}", *[str(p) for p in paths]],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    except Exception:
        pass


def _upload_bytes(key: str, target: Path, data: bytes) -> None:
    try:
        artifacts.write(key, target.relative_to(host_dir(key)).as_posix(), data, "upload")
    except (artifacts.ArchiveError, OSError, ValueError) as exc:
        raise WorkspaceError(str(exc)) from exc


def _store_attachment(key: str, name: str, data: bytes) -> str:
    """Publish a complete chat attachment without overwriting an earlier reference."""
    with artifacts._parent(key, f"uploads/{name}", create=True) as (fd, _):
        tmp = ".upload-" + uuid.uuid4().hex
        out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
        try:
            with os.fdopen(out, "wb") as file:
                file.write(data)
                file.flush()
                if os.geteuid() == 0:
                    os.fchown(file.fileno(), int(WS_UID), int(WS_UID))
            candidate = name
            while True:
                try:
                    # A link is atomic and fails on collision, including concurrent uploads.
                    os.link(tmp, candidate, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                    return f"uploads/{candidate}"
                except FileExistsError:
                    stem, ext = os.path.splitext(name)
                    suffix = "-" + uuid.uuid4().hex[:10] + ext
                    budget = 255 - len(suffix.encode())
                    if budget <= 0:
                        raise WorkspaceError("文件扩展名过长")
                    candidate = stem.encode()[:budget].decode(errors="ignore") + suffix
        finally:
            os.unlink(tmp, dir_fd=fd)


async def upload_file(user_id: str, filename: str, data: bytes) -> dict:
    key = sanitize_user_id(user_id)
    await ensure_workspace(key)
    await _enforce_storage_limit(key, len(data))
    safe = sanitize_filename(filename)
    try:
        path = await asyncio.to_thread(_store_attachment, key, safe, data)
    except OSError as exc:
        raise WorkspaceError("附件保存失败，请检查文件名、目录权限和可用空间") from exc
    return {"path": path}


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
        await asyncio.to_thread(_upload_bytes, key, target, data)
        targets.append(target)
        written.append(f"{dest}/{clean}" if dest else clean)
    # Host-side writes are root-owned; hand the written files and any new
    # directories to the workspace user so the agent (which runs as wsuser
    # inside the container) can edit them. (chown on many files can take
    # seconds — keep it off the event loop.)
    if targets:
        await asyncio.to_thread(_chown_ws, sorted(new_dirs) + targets)
    return {"paths": written, "bytes": total}


async def list_files(user_id: str) -> list[dict]:
    key = sanitize_user_id(user_id)
    up = host_dir(key) / "uploads"

    def _list() -> list[dict]:
        try:
            entries = sorted(up.iterdir())
        except OSError:
            return []
        return [{"name": e.name, "size": e.stat().st_size} for e in entries if e.is_file()]

    return await asyncio.to_thread(_list)


TREE_MAX_DEPTH = 4
TREE_MAX_ENTRIES = 200
FILE_READ_MAX = 200 * 1024


def _skip_dir(name: str) -> bool:
    # .skills: mirrored skill helper files (see skills.sync_skill_to_workspace) —
    # kept out of the tree so it stays user-files-only.
    # .tmp: the agent's scratch space (config.WS_TMP_DIRNAME) — helper scripts,
    # logs, downloads and browser shots. Never a deliverable, so it never shows.
    return name in {"node_modules", ".git", ".cache", ".npm", ".local", ".skills",
                    config.WS_TMP_DIRNAME}


async def list_tree(user_id: str, depth: int = TREE_MAX_DEPTH) -> dict:
    key = sanitize_user_id(user_id)
    root = host_dir(key)
    depth = min(depth or TREE_MAX_DEPTH, 8)
    # The frontend polls this every 15s while the panel is open; a recursive
    # walk of a large workspace is real I/O — keep it off the event loop.
    def _walk() -> dict:
        (root / "uploads").mkdir(parents=True, exist_ok=True)
        return {"dir": "/", "tree": _walk_tree_sync(root, depth)}
    return await asyncio.to_thread(_walk)


def _walk_tree_sync(abs_dir: Path, depth: int) -> list[dict]:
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
            children = _walk_tree_sync(e, depth - 1) if depth > 1 else []
            out.append({"name": e.name, "type": "dir",
                        "expanded": depth > 1 and bool(children), "children": children})
        elif e.is_file():
            out.append({"name": e.name, "type": "file", "size": e.stat().st_size})
    return out


async def read_workspace_file(user_id: str, rel_path: str) -> dict:
    key = sanitize_user_id(user_id)
    root = host_dir(key)
    rel = rel_path or ""

    def _read() -> dict:
        abs_path = (root / rel.lstrip("/")).resolve()
        if abs_path != root.resolve() and root.resolve() not in abs_path.parents:
            raise WorkspaceError("bad path")
        if not abs_path.is_file():
            raise WorkspaceError("not found")
        size = abs_path.stat().st_size
        if size > FILE_READ_MAX:
            return {"path": rel_path, "size": size, "notice": f"文件较大（{size} 字节），暂不预览"}
        return text_preview(rel_path, abs_path.read_bytes())

    return await asyncio.to_thread(_read)


def text_preview(path: str, data: bytes) -> dict:
    result = {"path": path, "size": len(data)}
    if b"\x00" not in data:
        try:
            return {**result, "content": data.decode("utf-8")}
        except UnicodeDecodeError:
            pass
    return {**result, "notice": "二进制文件，暂不预览"}
