"""Browser tool: headless Chromium over CDP (see cortex/browser_cdp.py).

Lets the agent open, screenshot, click, type, eval and read console output of
web pages — to verify the pages it writes. Screenshots are returned to the
model as images (the model is a VLM) AND saved under ``.tmp/shots/`` in the user's
workspace so the user can open them too.
"""
from __future__ import annotations

import asyncio
import base64
import json
import time
from typing import Annotated, Union

from langchain_core.messages import ToolMessage
from langchain_core.tools import InjectedToolCallId, tool

from .. import browser_cdp, config, identity

MAX_SHOT_BYTES = 1_600_000  # above this the image is omitted from model context
MAX_TEXT = 8_000

# __SEL__ / __TEXT__ are JSON-encoded and substituted (not str.format — the JS
# is full of braces).
_SNAP_JS = """(() => {
  const el = __SEL__ ? document.querySelector(__SEL__) : document.body;
  if (!el) return {found: false, url: location.href, title: document.title};
  return {found: true, url: location.href, title: document.title,
          text: (el.innerText || "").slice(0, 8000)};
})()"""

_CLICK_JS = """(() => {
  const el = document.querySelector(__SEL__);
  if (!el) return {found: false};
  el.scrollIntoView({block: "center"});
  const r = {found: true, tag: el.tagName.toLowerCase(),
             text: (el.textContent || "").trim().slice(0, 80),
             href: el.href || null};
  el.click();
  return r;
})()"""

_TYPE_JS = """(() => {
  const el = document.querySelector(__SEL__);
  if (!el) return {found: false};
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  desc.set.call(el, __TEXT__);
  el.dispatchEvent(new Event("input", {bubbles: true}));
  el.dispatchEvent(new Event("change", {bubbles: true}));
  return {found: true, value: el.value};
})()"""


def _js(s: str) -> str:
    return json.dumps(s or "")


def _save_shot(uid: str, data: bytes) -> str:
    # Under the hidden scratch dir: a screenshot is a verification artefact, not
    # a deliverable, and `shots/` at the workspace root piled up one file per
    # retry. The returned path is still workspace-relative, so present_files /
    # the preview panel open it exactly as before.
    d = config.WORKSPACE_BASE / uid / config.WS_TMP_DIRNAME / "shots"
    d.mkdir(parents=True, exist_ok=True)
    # ONE timestamp: computing it twice could return a path to a file that was
    # never written when the millisecond ticked between the two calls.
    name = f"shot-{int(time.time() * 1000)}.jpg"
    (d / name).write_bytes(data)
    return f"{config.WS_TMP_DIRNAME}/shots/{name}"


@tool
async def browser(
    action: str,
    url: str = "",
    selector: str = "",
    text: str = "",
    expression: str = "",
    fullPage: bool = False,
    waitMs: int = 1000,
    tool_call_id: Annotated[str, InjectedToolCallId] = "",
) -> Union[dict, ToolMessage]:
    """Drive a headless browser (Chromium over CDP) to open, inspect and interact with web pages.
    Primary use: VERIFY web pages you built. Start the page's server in the BACKGROUND with exec
    (e.g. `nohup python3 -m http.server 8000 >server.log 2>&1 &` so it survives the exec timeout),
    then: open http://localhost:8000 → screenshot → look at the image → fix the code → open again.

    Actions:
      open       — navigate to `url` (http/https; use http://localhost:<port> for workspace servers)
      screenshot — capture the rendered page as an image; YOU CAN SEE THE IMAGE (returned to you).
                   A copy is saved under .tmp/shots/ in the workspace — present_files it to show the user.
      click      — click the first element matching CSS `selector`
      type       — set the input/textarea at CSS `selector` to `text` (React-safe input events)
      snapshot   — the rendered text the user actually sees (whole page, or `selector` if given)
      eval       — run `expression` JS in the page, return its JSON value
      console    — console output + page errors captured since the last open
      close      — stop this user's browser (frees memory)

    The one page is kept between actions until the next `open` or `close`. Results include the
    final url/title; console errors are attached when present. If a screenshot looks blank or
    broken, check `console` and the server log before retrying.
    """
    uid = identity.user_id()
    if not uid:
        return {"error": "no user identified for this request"}
    act = (action or "").strip().lower()
    if act not in ("open", "screenshot", "click", "type", "snapshot", "eval", "console", "close"):
        return {"error": f"unknown action: {action!r} (open|screenshot|click|type|snapshot|eval|console|close)"}

    if act == "close":
        s = browser_cdp._sessions.get(uid)  # noqa: SLF001 - no launch on close
        if s is not None:
            await s.shutdown()
            browser_cdp._sessions.pop(uid, None)  # noqa: SLF001
        return {"action": "close", "ok": True}

    try:
        s = await browser_cdp.get_session(uid)
    except browser_cdp.BrowserError as e:
        return {"error": str(e)}
    s.busy = True
    try:
        return await _do_action(s, uid, act, url, selector, text, expression,
                                fullPage, waitMs, tool_call_id)
    except browser_cdp.CdpError as e:
        return {"error": str(e)}
    finally:
        s.busy = False
        s.last_used = time.monotonic()


async def _do_action(s, uid: str, act: str, url: str, selector: str, text: str,
                     expression: str, fullPage: bool, waitMs: int, tool_call_id: str):
    if act == "open":
        if not url:
            return {"error": "open 需要 url"}
        if not url.lower().startswith(("http://", "https://")):
            return {"error": "url 必须是 http(s) 地址"}
        target = await browser_cdp.resolve_target_url(uid, url)
        page = await s.ensure_page()
        res = await page.navigate(target, wait_ms=max(0, min(waitMs, 10_000)))
        out: dict = {"action": "open", "ok": not res.get("error"),
                     "url": res.get("url"), "title": res.get("title")}
        if res.get("error"):
            out["error"] = res["error"]
        errs = page.errors(5)
        if errs:
            out["consoleErrors"] = errs
        return out

    page = s.page
    if page is None or page.dead:
        return {"error": "还没有打开页面，请先用 action=open 打开"}

    if act == "screenshot":
        data, w, h = await page.screenshot(fullPage)
        path = _save_shot(uid, data) if data else ""
        lines = [f"截图已保存至 {path}（{w}x{h}），当前页面 {page.url}「{page.title}」."]
        errs = page.errors(5)
        if errs:
            lines.append("页面 console 报错：")
            lines.extend(f"- {e}" for e in errs)
        if len(data) > MAX_SHOT_BYTES:
            return {"action": "screenshot", "path": path,
                    "note": f"截图 {len(data)} 字节过大，本次未附图"}
        content: list[dict] = [{"type": "text", "text": "\n".join(lines)}]
        content.append({"type": "image_url",
                        "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(data).decode()}})
        return ToolMessage(content=content, tool_call_id=tool_call_id, name="browser")

    if act == "click":
        if not selector:
            return {"error": "click 需要 CSS selector"}
        before = page.url
        r = await page.eval(_CLICK_JS.replace("__SEL__", _js(selector)))
        await _settle(page, 800)
        return {"action": "click", "result": r, "url": page.url, "title": page.title,
                "navigated": page.url != before}

    if act == "type":
        if not selector:
            return {"error": "type 需要 CSS selector"}
        r = await page.eval(_TYPE_JS.replace("__SEL__", _js(selector))
                            .replace("__TEXT__", _js(text)))
        await _settle(page, 400)
        return {"action": "type", "result": r, "url": page.url, "title": page.title}

    if act == "snapshot":
        r = await page.eval(_SNAP_JS.replace("__SEL__", _js(selector))) or {"found": False}
        if isinstance(r, dict) and isinstance(r.get("text"), str):
            r["text"] = r["text"][:MAX_TEXT]
        return {"action": "snapshot", "result": r}

    if act == "eval":
        if not expression:
            return {"error": "eval 需要 expression"}
        res = await s.cmd("Runtime.evaluate",
                          {"expression": expression, "returnByValue": True,
                           "awaitPromise": True},
                          session=page.sid)
        out = {"action": "eval"}
        if (res or {}).get("exceptionDetails"):
            ed = res["exceptionDetails"]
            out["error"] = (ed.get("text") or "exception") + (
                "\n" + ed["exception"].get("description", "") if ed.get("exception") else "")
        else:
            v = (res or {}).get("result", {}).get("value")
            try:
                out["result"] = json.dumps(v, ensure_ascii=False, default=str)[:MAX_TEXT]
            except Exception:
                out["result"] = str(v)[:MAX_TEXT]
        return out

    if act == "console":
        entries = page.console[-100:]
        return {"action": "console", "count": len(page.console), "entries": entries}

    return {"error": f"unknown action: {act!r}"}


async def _settle(page, ms: int) -> None:
    await asyncio.sleep(min(ms, 5000) / 1000)
    page.url = await page.eval("location.href") or page.url
    page.title = (await page.eval("document.title")) or page.title
