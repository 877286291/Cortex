"""Headless Chromium over CDP — the engine behind the agent's ``browser`` tool.

One Chromium instance per user, launched on first use INSIDE the backend
container (the image ships chromium; see Dockerfile) and driven over the
Chrome DevTools Protocol WebSocket. The tool uses it to open pages, capture
screenshots (returned to the model as images — the model is a VLM and can
look at them), click/type/evaluate, and read console output, so the agent can
verify the web pages it writes.

Workspace reachability: per-user workspace containers sit on the default
docker bridge, unreachable from here by name. Before navigating to
``http://localhost:<port>`` the engine joins the user's workspace container
to this container's compose network (``docker network connect``, idempotent)
and rewrites the host to the container name, so a server the agent started in
the workspace is reachable exactly as the agent launched it.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Optional

import httpx
import websockets

VIEWPORT_W, VIEWPORT_H = 1280, 800
CHROME_BIN = os.environ.get("CORTEX_CHROME_BIN", "chromium")
IDLE_KILL_S = 15 * 60          # kill a user's browser idle for this long
CDP_TIMEOUT_S = 20
LAUNCH_TIMEOUT_S = 30
LOAD_WAIT_S = 15
MAX_CONSOLE = 300


class BrowserError(Exception):
    """Browser unavailable / failed to start (surfaced to the tool caller)."""


class CdpError(Exception):
    """A CDP command failed (surfaced as a tool result error)."""


def _format_cdp_args(args: Any) -> str:
    """Render Runtime.consoleAPICalled args into one readable string."""
    parts = []
    for a in (args or [])[:8]:
        if not isinstance(a, dict):
            continue
        v = a.get("value")
        if v is None:
            v = a.get("description") or a.get("unserializableValue")
        if v is None:
            continue
        if not isinstance(v, str):
            try:
                v = json.dumps(v, ensure_ascii=False)
            except Exception:
                v = str(v)
        parts.append(v)
    return " ".join(parts).strip()


class CdpSession:
    """One Chromium process + its CDP WebSocket (one page target attached)."""

    def __init__(self, uid: str):
        self.uid = uid
        self.proc: Optional[subprocess.Popen] = None
        self.ws = None
        self.page: Optional["_Page"] = None
        self._id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._recv_task: Optional[asyncio.Task] = None
        self._alive = False
        self.last_used = time.monotonic()
        self.busy = False

    # ── lifecycle ──────────────────────────────────────────────────────────
    def alive(self) -> bool:
        return (self._alive and self.ws is not None
                and self.proc is not None and self.proc.poll() is None)

    async def launch(self) -> None:
        data_dir = Path(f"/tmp/cortex-browser/{self.uid}")
        # Fresh profile every launch: a stale SingletonLock (left by a killed
        # instance) makes chromium abort with "profile corruption" (exit 21).
        # The dir is /tmp-only state anyway — nothing needs to survive.
        shutil.rmtree(data_dir, ignore_errors=True)
        data_dir.mkdir(parents=True, exist_ok=True)
        log_path = data_dir / "chrome.log"
        args = [CHROME_BIN, "--headless=new", "--no-sandbox", "--disable-gpu",
                "--disable-dev-shm-usage", "--hide-scrollbars",
                "--force-color-profile=srgb", f"--window-size={VIEWPORT_W},{VIEWPORT_H}",
                f"--user-data-dir={data_dir}", "--remote-debugging-port=0", "about:blank"]
        logf = open(log_path, "ab")
        try:
            self.proc = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT,
                                         start_new_session=True)
        except FileNotFoundError:
            raise BrowserError("chromium 未安装或不在 PATH（后端镜像需包含 chromium）")
        port_file = data_dir / "DevToolsActivePort"
        with contextlib.suppress(FileNotFoundError):
            port_file.unlink()
        port: Optional[int] = None
        deadline = time.monotonic() + LAUNCH_TIMEOUT_S
        while time.monotonic() < deadline:
            rc = self.proc.poll()
            if rc is not None:
                tail = ""
                with contextlib.suppress(Exception):
                    tail = log_path.read_text(errors="replace")[-400:]
                self.shutdown_sync()
                raise BrowserError(f"chromium 启动后退出（code {rc}）{tail}")
            if port_file.exists():
                try:
                    port = int(port_file.read_text().splitlines()[0].strip())
                    break
                except (ValueError, IndexError):
                    pass
            await asyncio.sleep(0.3)
        if port is None:
            self.shutdown_sync()
            raise BrowserError(f"chromium 未在 {LAUNCH_TIMEOUT_S}s 内打开 CDP 端口")
        ws_url = None
        async with httpx.AsyncClient(timeout=5) as client:
            deadline = time.monotonic() + LAUNCH_TIMEOUT_S
            while time.monotonic() < deadline:
                try:
                    r = await client.get(f"http://127.0.0.1:{port}/json/version")
                    if r.status_code == 200:
                        ws_url = r.json().get("webSocketDebuggerUrl")
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.5)
        if not ws_url:
            self.shutdown_sync()
            raise BrowserError("CDP /json/version 未就绪")
        try:
            self.ws = await websockets.connect(ws_url, max_size=128 * 1024 * 1024)
        except Exception as e:
            self.shutdown_sync()
            raise BrowserError(f"连接 CDP WebSocket 失败：{e}") from e
        logf.close()
        self._alive = True
        self._recv_task = asyncio.create_task(self._recv_loop())
        self.last_used = time.monotonic()

    def shutdown_sync(self) -> None:
        if self.proc:
            with contextlib.suppress(ProcessLookupError):
                self.proc.terminate()
            self.proc = None

    async def shutdown(self) -> None:
        self._alive = False
        if self._recv_task:
            self._recv_task.cancel()
            with contextlib.suppress(Exception, asyncio.CancelledError):
                await self._recv_task
            self._recv_task = None
        if self.ws:
            with contextlib.suppress(Exception):
                await self.ws.close()
            self.ws = None
        if self.proc:
            with contextlib.suppress(ProcessLookupError):
                self.proc.terminate()
            try:
                await asyncio.wait_for(asyncio.to_thread(self.proc.wait), 5)
            except asyncio.TimeoutError:
                with contextlib.suppress(ProcessLookupError):
                    self.proc.kill()
            self.proc = None
        self._fail_pending()
        self.page = None

    def _fail_pending(self) -> None:
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(CdpError("浏览器连接已断开"))
        self._pending.clear()

    # ── CDP transport ──────────────────────────────────────────────────────
    async def cmd(self, method: str, params: Optional[dict] = None,
                  session: Optional[str] = None, timeout: float = CDP_TIMEOUT_S) -> Any:
        if not self.alive():
            raise CdpError("浏览器会话不可用，请重新 open")
        self._id += 1
        mid = self._id
        fut = asyncio.get_running_loop().create_future()
        self._pending[mid] = fut
        payload: dict = {"id": mid, "method": method}
        if params is not None:
            payload["params"] = params
        if session:
            payload["sessionId"] = session
        try:
            await self.ws.send(json.dumps(payload))
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError as e:
            self._pending.pop(mid, None)
            raise CdpError(f"CDP {method} 超时（{timeout}s）") from e
        except websockets.ConnectionClosed as e:
            self._pending.pop(mid, None)
            raise CdpError(f"CDP {method} 连接断开") from e

    async def _recv_loop(self) -> None:
        try:
            async for raw in self.ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                mid = msg.get("id")
                if mid is not None:
                    fut = self._pending.pop(mid, None)
                    if fut and not fut.done():
                        if "error" in msg:
                            err = msg.get("error") or {}
                            fut.set_exception(CdpError(str(err.get("message") or err)))
                        else:
                            fut.set_result(msg.get("result"))
                    continue
                page = self.page
                if page is None or msg.get("sessionId") != page.sid:
                    continue
                method, params = msg.get("method"), msg.get("params") or {}
                if method in ("Page.loadEventFired", "Page.frameStoppedLoading"):
                    page._load.set()
                elif method == "Runtime.consoleAPICalled":
                    page._push_console(params.get("type", "log"), _format_cdp_args(params.get("args")))
                elif method == "Runtime.exceptionThrown":
                    ed = params.get("exceptionDetails") or {}
                    txt = ed.get("text") or ""
                    ex = ed.get("exception") or {}
                    if ex.get("description"):
                        txt = (txt + "\n" + ex["description"]).strip()
                    page._push_console("error", txt)
                elif method == "Log.entryAdded":
                    e = params.get("entry") or {}
                    page._push_console(e.get("level", "info"), e.get("text") or "")
                elif method in ("Target.targetCrashed", "Target.detachedFromTarget"):
                    if params.get("targetId") == page.target_id:
                        page.dead = True
        except websockets.ConnectionClosed:
            pass
        except Exception as e:  # noqa: BLE001
            print(f"[browser] recv loop error for {self.uid}: {e}")
        finally:
            self._alive = False
            self._fail_pending()

    # ── page target ────────────────────────────────────────────────────────
    async def ensure_page(self) -> "_Page":
        p = self.page
        if p is not None and not p.dead:
            return p
        if p is not None:
            with contextlib.suppress(Exception):
                await self.cmd("Target.closeTarget", {"targetId": p.target_id})
        res = await self.cmd("Target.createTarget", {"url": "about:blank"})
        tid = res.get("targetId")
        att = await self.cmd("Target.attachToTarget", {"targetId": tid, "flatten": True})
        p = _Page(self, tid or "", att.get("sessionId") or "")
        self.page = p
        await p.init()
        return p


class _Page:
    """One attached page target: navigation, screenshot, JS, console buffer."""

    def __init__(self, sess: CdpSession, target_id: str, session_id: str):
        self.sess = sess
        self.target_id = target_id
        self.sid = session_id
        self.console: list[dict] = []
        self.url = "about:blank"
        self.title = ""
        self.dead = False
        self._load = asyncio.Event()

    async def init(self) -> None:
        s = self.sess
        await s.cmd("Page.enable", session=self.sid)
        await s.cmd("Runtime.enable", session=self.sid)
        await s.cmd("Log.enable", session=self.sid)
        await s.cmd("Emulation.setDeviceMetricsOverride",
                    {"width": VIEWPORT_W, "height": VIEWPORT_H,
                     "deviceScaleFactor": 1, "mobile": False},
                    session=self.sid)

    def _push_console(self, level: str, text: str) -> None:
        t = (text or "").strip()
        if not t:
            return
        self.console.append({"level": level, "text": t[:1000]})
        if len(self.console) > MAX_CONSOLE:
            self.console = self.console[-MAX_CONSOLE:]

    def errors(self, limit: int = 5) -> list[str]:
        """Newest console error/exception texts (uncaught JS errors)."""
        out = []
        for e in reversed(self.console):
            if e["level"] == "error":
                out.append(e["text"])
            if len(out) >= limit:
                break
        return out

    async def navigate(self, url: str, wait_ms: int = 1000) -> dict:
        self.console.clear()
        self._load = asyncio.Event()
        self.url = url
        err: Optional[str] = None
        try:
            res = await self.sess.cmd("Page.navigate", {"url": url},
                                      session=self.sid, timeout=30)
            err = (res or {}).get("errorText")
        except CdpError as e:
            err = str(e)
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self._load.wait(), timeout=LOAD_WAIT_S)
        if wait_ms > 0:  # let page JS finish settling before we report/shot
            await asyncio.sleep(min(wait_ms, 10_000) / 1000)
        self.url = await self.eval("location.href") or url
        self.title = (await self.eval("document.title")) or ""
        return {"url": self.url, "title": self.title, "error": err}

    async def eval(self, expression: str) -> Any:
        try:
            res = await self.sess.cmd(
                "Runtime.evaluate",
                {"expression": expression, "returnByValue": True, "awaitPromise": True},
                session=self.sid)
        except CdpError:
            return None
        if (res or {}).get("exceptionDetails"):
            return None
        return (res or {}).get("result", {}).get("value")

    async def screenshot(self, full_page: bool = False) -> tuple[bytes, int, int]:
        cap: dict = {"format": "jpeg", "quality": 60}
        if full_page:
            cap["captureBeyondViewport"] = True
        res = await self.sess.cmd("Page.captureScreenshot", cap,
                                  session=self.sid, timeout=30)
        data = base64.b64decode((res or {}).get("data") or "")
        w, h = VIEWPORT_W, VIEWPORT_H
        with contextlib.suppress(CdpError, Exception):
            m = await self.sess.cmd("Page.getLayoutMetrics", session=self.sid)
            css = (m or {}).get("cssContentSize") or {}
            w, h = int(css.get("width") or w), int(css.get("height") or h)
        return data, w, h


# ── Per-user session manager ───────────────────────────────────────────────
_sessions: dict[str, CdpSession] = {}
_locks: dict[str, asyncio.Lock] = {}


def _lock_for(uid: str) -> asyncio.Lock:
    return _locks.setdefault(uid, asyncio.Lock())


async def get_session(uid: str) -> CdpSession:
    """Get (lazily launching) the user's browser session; reap idle others."""
    now = time.monotonic()
    for u, s in list(_sessions.items()):
        if u != uid and now - s.last_used > IDLE_KILL_S and not s.busy:
            print(f"[browser] reaping idle browser session for {u}")
            with contextlib.suppress(Exception):
                await s.shutdown()
            _sessions.pop(u, None)
    async with _lock_for(uid):
        s = _sessions.get(uid)
        if s is not None and s.alive():
            s.last_used = now
            return s
        if s is not None:
            with contextlib.suppress(Exception):
                await s.shutdown()
            _sessions.pop(uid, None)
        s = CdpSession(uid)
        await s.launch()
        _sessions[uid] = s
        return s


# ── Workspace network reachability ─────────────────────────────────────────
_net_cache: Optional[str] = None


async def backend_network_name() -> str:
    """Name of the docker network this backend container sits on (cached)."""
    global _net_cache
    if _net_cache:
        return _net_cache
    from .workspace_sandbox import _docker
    name = os.environ.get("HOSTNAME") or "cortex-backend"
    r = await _docker(["inspect", "--format",
                       "{{range $n, $c := .NetworkSettings.Networks}}{{$n}} {{end}}",
                       name], timeout=10)
    names = [x for x in r["stdout"].split() if x]
    _net_cache = names[0] if (r["exit"] == 0 and names) else "cortex_default"
    return _net_cache


async def ensure_ws_network(uid: str) -> bool:
    """Join the user's workspace container to the backend network (idempotent).

    After this, the container is reachable by name (``cortex-ws-<uid>``) from
    the browser. Returns False when the container doesn't exist / can't join.
    """
    from .workspace_sandbox import _docker, container_name
    cname = container_name(uid)
    if (await _docker(["inspect", cname], timeout=10))["exit"] != 0:
        return False
    net = await backend_network_name()
    r = await _docker(["network", "connect", net, cname], timeout=30)
    err = (r["stderr"] or "").lower()
    if r["exit"] != 0 and "already connected" not in err and "already exists" not in err:
        print(f"[browser] network connect failed for {cname}: {r['stderr'] or r['stdout']}")
        return False
    return True


_LOCALHOST_RE = re.compile(r"^https?://(?:localhost|127\.0\.0\.1|\[?::1\]?):(\d+)(/.*)?$",
                           re.I)


async def resolve_target_url(uid: str, url: str) -> str:
    """Rewrite http://localhost:<port> to the user's workspace container name.

    The agent starts dev servers inside the workspace and refers to them as
    localhost:<port>; from this container that host part means nothing, so we
    join the ws network and point at the container by name instead. External
    URLs pass through unchanged.
    """
    m = _LOCALHOST_RE.match((url or "").strip())
    if not m:
        return url
    if await ensure_ws_network(uid):
        return f"http://cortex-ws-{uid}:{m.group(1)}" + (m.group(2) or "")
    return url
