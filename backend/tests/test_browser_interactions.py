import asyncio
import shutil
from uuid import uuid4

import pytest

from cortex import browser_cdp
from cortex.agents.turn_check import TurnCheck
from cortex.tools.browser_tool import _do_action


def test_wait_must_observe_requested_result_after_select():
    check = TurnCheck("在下拉框中选择上海，确认页面出现“已保存”", set(), False)
    check.observe("browser", {"action": "select", "result": {"found": True}}, False)
    check.observe("browser", {"action": "wait", "result": {"found": True, "text": "加载中"}}, False)
    assert "browser" in check.pending
    check.observe("browser", {"action": "wait", "result": {"found": True, "text": "更新已保存"}}, False)
    assert not check.pending


@pytest.mark.skipif(not shutil.which(browser_cdp.CHROME_BIN), reason="Chromium unavailable")
def test_real_browser_locate_select_and_wait():
    async def scenario():
        session = browser_cdp.CdpSession("browser-test-" + uuid4().hex)
        async def action(name, selector="", text="", wait=1000):
            return await _do_action(session, session.uid, name, "", selector, text, "", False, wait, "id")
        try:
            await session.launch()
            page = await session.ensure_page()
            await page.eval("""document.body.innerHTML =
                '<input type=password id=p><button>One</button><button>Two</button>' +
                '<select id=city><option>北京</option><option>上海</option></select><div id=out></div>';
                document.querySelector('#city').onchange = () => setTimeout(() => {
                    document.querySelector('#out').textContent = '更新已保存';
                }, 550); true""")
            found = await action("elements")
            assert found["result"]["elements"][-1]["selector"] == "#city"
            assert not (await action("click", "button"))["result"]["found"]
            typed = await action("type", "#p", "private-example")
            assert typed["result"]["found"] and "private-example" not in str(typed)
            assert (await action("select", "#city", "上海"))["result"]["found"]
            assert (await action("wait", "#out", "已保存"))["result"]["found"]
            assert (await action("wait", "text=更新已保存"))["result"]["found"]
            assert (await action("wait", "text=其他结果", wait=20))["timedOut"]
            assert (await action("wait", "#missing", wait=20))["timedOut"]
        finally:
            await session.shutdown()
            shutil.rmtree("/tmp/cortex-browser/" + session.uid, ignore_errors=True)
    asyncio.run(scenario())
