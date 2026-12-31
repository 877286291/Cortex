// Run with playwright-core on NODE_PATH and the production frontend on port 3004.
const assert = require("node:assert/strict");
const {test} = require("node:test");
const {chromium} = require("playwright-core");

test("regenerate a selected reply without changing later turns", async (t) => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = "http://localhost:3004";
  await page.context().addCookies([{name: "cortex_token", value: "fixture", url}]);
  await page.route(/\/(auth|workspace|agent)\//, route => route.fulfill({
    json: {user: {id: "test", name: "Test"}, threads: [], models: ["test"], projects: [], files: [], skills: []},
  }));
  page.setDefaultTimeout(5000);
  const message = (role, messageId, delta) => [
    {type: "TEXT_MESSAGE_START", role, messageId},
    {type: "TEXT_MESSAGE_CONTENT", messageId, delta},
    {type: "TEXT_MESSAGE_END", messageId},
  ];
  const reply = (id, text) => [
    {type: "RUN_STARTED", runId: id},
    ...message("assistant", id, text),
    {type: "RUN_FINISHED", runId: id},
  ];
  const requests = [];
  const answers = ["第一条", "第二条", "第三条"];
  await page.route("**/copilotkit", async route => {
    const {method, body} = route.request().postDataJSON();
    let events;
    if (method === "agent/connect") {
      events = answers.flatMap((answer, i) => [
        ...message("user", "u" + i, "继续"), ...reply("a" + i, answer),
      ]);
    } else {
      requests.push(body);
      if (requests.length === 1) {
        answers[1] = "新回答";
        events = reply("new", answers[1]);
      } else {
        events = [...reply("cancel", "中断片段").slice(0, -1),
          {type: "RUN_FINISHED", runId: "cancel", outcome: {type: "cancelled"}}];
      }
    }
    await route.fulfill({contentType: "text/event-stream",
      body: events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("")});
  });
  await page.goto(url + "/regen-test");
  const buttons = page.locator('button[aria-label="重新生成"]');
  await buttons.nth(2).waitFor();
  await buttons.nth(1).click();
  await page.getByText("新回答", {exact: true}).waitFor();
  assert.equal(requests[0].regenerate, true);
  assert.equal(requests[0].regenerateBefore, "u2");
  assert.deepEqual(requests[0].messages.map(m => m.id), ["u0", "a0", "u1"]);
  await buttons.first().click();
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="重新生成"]').length === 3);
  assert.equal(requests[1].regenerateBefore, "u1");
  const transcript = page.locator(".cortex-transcript");
  assert.match(await transcript.innerText(), /第一条.*新回答.*第三条/s);
  assert.doesNotMatch(await transcript.innerText(), /中断片段|第二条/);
  await page.reload();
  await buttons.nth(2).waitFor();
  assert.match(await transcript.innerText(), /第一条.*新回答.*第三条/s);
});
