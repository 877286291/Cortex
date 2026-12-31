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
from typing import Annotated, Literal, Union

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

_ELEMENTS_JS = """(() => {
  const els = [...document.querySelectorAll(
    'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[contenteditable=true]')];
  const visible = els.filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
  function selector(el) {
    const path = [];
    for (let e = el; e; e = e.parentElement) {
      if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) {
        path.unshift('#' + CSS.escape(e.id));
        break;
      }
      const n = e.parentElement ? Array.from(e.parentElement.children).indexOf(e)+1 : 1;
      path.unshift(e.localName + ':nth-child(' + n + ')');
    }
    return path.join(' > ');
  }
  return {url:location.href, total:visible.length, elements:visible.slice(0, 60).map(el => ({
    selector:selector(el), tag:el.localName, type:el.type || el.getAttribute('role'),
    label:(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder ||
           el.innerText || el.title || '').trim().slice(0,100),
    disabled:el.matches(':disabled,[aria-disabled=true]'),
    options:el.options ? Array.from(el.options).slice(0,20).map(o=>o.text.slice(0,80)) : undefined
  }))};
})()"""

_ACTION_JS = """(({action, selector, text}) => {
  let matches;
  try { matches = document.querySelectorAll(selector); }
  catch { return {found:false, error:'无效的 CSS 选择器'}; }
  if (matches.length !== 1) return {found:false, count:matches.length, error:'请用 elements 定位唯一元素'};
  const el = matches[0];
  if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible' ||
      el.matches(':disabled,[aria-disabled=true]')) return {found:false, error:'元素不可见或已禁用'};
  el.scrollIntoView({block:'center'});
  if (action === 'click') {
    el.click();
    return {found:true, tag:el.localName};
  }
  if (action === 'select') {
    if (!(el instanceof HTMLSelectElement)) return {found:false, error:'目标不是下拉框'};
    const opts = Array.from(el.options).filter(o => o.value === text || o.text.trim() === text);
    if (opts.length !== 1 || opts[0].matches(':disabled')) return {found:false, error:'缺少唯一可用选项'};
    el.selectedIndex = opts[0].index;
  } else {
    if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) || el.readOnly ||
        ['button','submit','reset','file','checkbox','radio','image'].includes(el.type))
      return {found:false, error:'目标不可输入'};
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text);
  }
  el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new Event('change',{bubbles:true}));
  return {found:action === 'select' ? el.value === text || el.selectedOptions[0]?.text.trim() === text
                                    : el.value === text, tag:el.localName};
})(__ARGS__)"""

_WAIT_JS = """(({selector, text}) => {
  let el;
  try { el = selector ? document.querySelector(selector) : document.body; }
  catch { return {found:false, error:'无效的 CSS 选择器'}; }
  if (!el || !el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return {found:false};
  const body = el.innerText || '';
  const pos = body.indexOf(text);
  if (pos < 0) return {found:false};
  return {found:true, url:location.href, text:body.slice(Math.max(pos-120,0),pos+text.length+240)};
})(__ARGS__)"""

_action_locks = {}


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
    action: Literal["open", "screenshot", "click", "type", "snapshot", "eval", "console", "close", "elements", "select", "wait"],
    url: str = "",
    selector: str = "",
    text: str = "",
    expression: str = "",
    fullPage: bool = False,
    waitMs: int = 1000,
    tool_call_id: Annotated[str, InjectedToolCallId] = "",
) -> Union[dict, ToolMessage]:
    """Control one persistent browser page sequentially. Start local servers in the background
    via exec, then open an http(s) url (localhost for workspace servers). screenshot returns
    an image and a saved path, snapshot reads visible text. click/type use a CSS selector,
    elements lists unique selectors. type/select take text. wait polls for visible selector or text
    up to waitMs. For visible words set text, not selector. eval runs JS. Check console for errors.
    """
    uid = identity.workspace_id()
    if not uid:
        return {"error": "no user identified for this request"}
    act = (action or "").strip().lower()
    async with _action_locks.setdefault(uid, asyncio.Lock()):
        return await _serialized(uid, act, url, selector, text, expression, fullPage, waitMs, tool_call_id)


async def _serialized(uid, act, url, selector, text, expression, fullPage, waitMs, tool_call_id):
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
        from ..llm import run_options
        options = run_options()
        if options and not options.images:
            return {"action": "screenshot", "path": path, "note": "当前模型已关闭图片输入"}
        if len(data) > MAX_SHOT_BYTES:
            return {"action": "screenshot", "path": path,
                    "note": f"截图 {len(data)} 字节过大，本次未附图"}
        content: list[dict] = [{"type": "text", "text": "\n".join(lines)}]
        content.append({"type": "image_url",
                        "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(data).decode()}})
        return ToolMessage(content=content, tool_call_id=tool_call_id, name="browser")

    if act == "elements":
        result = await page.eval(_ELEMENTS_JS)
        return {"action": act, "result": result} if result else {"error": "无法枚举页面元素"}

    if act in {"click", "type", "select", "wait"}:
        # Models sometimes use Playwright's text locator instead of the text field.
        if act == "wait" and not text and selector.startswith("text="):
            text, selector = selector[5:].strip(), ""
        args = json.dumps(dict(action=act, selector=selector, text=text))
        if act == "wait":
            if not (selector or text):
                return {"error": "wait 需要 selector 或 text"}
            deadline = time.monotonic() + min(10000, max(waitMs, 0)) / 1000
            while True:
                result = await page.eval(_WAIT_JS.replace("__ARGS__", args)) or {"found": False}
                if result.get("found") or result.get("error"):
                    return {"action": act, "result": result}
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return {"action": act, "result": result, "timedOut": True}
                await asyncio.sleep(min(.15, remaining))
        if not selector:
            return {"error": f"{act} 需要 CSS selector"}
        before = page.url
        result = await page.eval(_ACTION_JS.replace("__ARGS__", args)) or {"found": False}
        if result.get("found"):
            await _settle(page, 800 if act == "click" else 400)
        return {"action": act, "result": result, "url": page.url, "title": page.title,
                "navigated": page.url != before}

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
