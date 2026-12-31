// Run with playwright-core on NODE_PATH and the production frontend on port 3004.
const assert = require("node:assert/strict");
const {test} = require("node:test");
const {chromium} = require("playwright-core");

test("execution stays open between tools and respects manual toggles", async (t) => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = "http://localhost:3004";
  await page.context().addCookies([{name: "cortex_token", value: "fixture", url}]);
  await page.route(/\/(auth|workspace|agent)\//, route => route.fulfill({
    json: {user: {id: "test", name: "Test"}, threads: [], models: ["test"], projects: [], files: [], skills: []},
  }));
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (url, init) => {
      if (url !== "/copilotkit") return original(url, init);
      if (JSON.parse(init.body).method !== "agent/run") return new Response("");
      return new Response(new ReadableStream({
        start(controller) {
          window.emit = event => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        },
      }), {headers: {"Content-Type": "text/event-stream"}});
    };
  });
  await page.goto(url);
  const input = page.locator("textarea:visible,[contenteditable=true]:visible").first();
  await input.fill("今天天气怎么样");
  await input.press("Enter");
  await page.waitForFunction(() => window.emit != null);
  const send = (type, toolCallId) => page.evaluate(event => window.emit(event),
    {type, toolCallId, toolCallName: "webSearch", content: toolCallId === "a" ? JSON.stringify({exitCode: 1}) : "{}", runId: "run"});
  const button = page.locator(".cortex-execution > button");
  async function check(label, expanded) {
    await button.filter({hasText: label}).waitFor();
    assert.equal(await button.getAttribute("aria-expanded"), String(expanded));
    assert.doesNotMatch(await button.innerText(), /失败/);
  }
  await send("RUN_STARTED");
  await send("TOOL_CALL_START", "a");
  await check("执行中", true);
  await send("TOOL_CALL_RESULT", "a");
  await check("执行记录", true);
  await page.locator(".cortex-execution ol").getByText("执行失败").waitFor();
  await button.click();
  await send("TOOL_CALL_START", "b");
  await check("执行中", false);
  await button.click();
  await send("TOOL_CALL_RESULT", "b");
  await check("执行记录", true);
});
