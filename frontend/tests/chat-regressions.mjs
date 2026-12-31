// Run with Node 22.15+ using node --test tests/chat-regressions.mjs.
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import test from "node:test";

// Resolve the extensionless TS imports normally handled by Next.
registerHooks({
  resolve(specifier, context, next) {
    // Navigation icons are unrelated to message conversion.
    if (specifier === "@gravity-ui/icons") {
      return next("data:text/javascript,export const Archive=null, Folders=null, Compass=null, Clock=null, CopyPicture=null, Plus=null", context);
    }
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier)) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const {resetRunState, toUiMessages} = await import("../src/lib/agui-chat.ts");
const {loadModels, getModelChoice, setModelChoice} = await import("../src/lib/model-choice.ts");

test("use deployment models and omit model when unavailable", async (t) => {
  const signal = new AbortController().signal;
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({models: ["custom", "second"]}),
  );
  assert.equal(getModelChoice(), undefined);
  await loadModels(signal);
  assert.equal(getModelChoice(), "custom");
  setModelChoice("second");
  assert.equal(getModelChoice(), "second");
  request.mock.mockImplementation(async () => Response.json({models: ["new"]}));
  await loadModels(signal);
  assert.equal(getModelChoice(), "new");
  request.mock.mockImplementation(async () => new Response(null, {status: 503}));
  await loadModels(signal);
  assert.equal(getModelChoice(), undefined);
});

function reply(id, path, text = "", preamble = false) {
  const tools = path ? [{id: "call", name: "write", output: JSON.stringify({path})}] : [];
  return {id, role: "assistant", text, preamble, tools, reasoningPhases: [], status: "complete"};
}

test("reused tool ids cannot carry paths across threads", () => {
  for (const path of ["first.md", "second.md"]) {
    resetRunState();
    const [row] = toUiMessages([reply("same", path)]);
    assert.equal(row.fileGroup.files[0].path, path);
  }
});

test("interrupted reply shows files once even when preambles merge", () => {
  resetRunState();
  const messages = [reply("one", null, "计划", true), reply("two", "result.md", "写入", true)];
  const rows = toUiMessages(messages);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fileGroup.files[0].path, "result.md");
  const finished = toUiMessages([...messages, reply("answer", null, "完成")]);
  assert.deepEqual(finished.filter((row) => row.fileGroup).map((row) => row.id), ["answer"]);
});

test("present_files exposes files and links without duplicating write outputs", () => {
  resetRunState();
  const row = reply("activity", "a.md");
  row.tools.push({id: "cards", name: "present_files", output: JSON.stringify({
    kind: "present_files", items: [
      {kind: "file", target: "a.md"}, {kind: "file", target: ".tmp/shot.png", label: "截图"},
      {kind: "link", target: "https://example.org", label: "来源"},
    ],
  })});
  const [only] = toUiMessages([row]);
  assert.deepEqual(only.fileGroup.files.map((file) => file.path), ["a.md", ".tmp/shot.png"]);
  assert.equal(only.sourceGroup.sources[0].url, "https://example.org");
});

test("thinking picker survives unavailable storage", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {configurable: true, get() { throw Error("disabled"); }});
  try {
    const {setThinkingMode, thinkingRunFields} = await import("../src/lib/thinking-choice.ts");
    assert.deepEqual(thinkingRunFields(), {enableThinking: true, thinkingEffort: "auto"});
    for (const mode of ["off", "low", "medium", "xhigh", "auto"]) {
      setThinkingMode(mode);
      assert.deepEqual(thinkingRunFields(), mode === "off" ? {enableThinking: false} :
        {enableThinking: true, thinkingEffort: mode});
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});

test("artifact library keeps revisions newest first and separates same-named files", async () => {
  const {groupVersions, versionUrl} = await import("../src/lib/artifacts.ts");
  const rows = [{id: 3, path: "one/a.md"}, {id: 2, path: "two/a.md"}, {id: 1, path: "one/a.md"}];
  assert.deepEqual(groupVersions(rows).map((group) => group.map((row) => row.id)), [[3, 1], [2]]);
  assert.equal(versionUrl(1), "/agent/artifacts/1");
});

test("scheduled tasks have a standalone sidebar destination", async () => {
  const {CHAT_NAV_ITEMS, resolveChatActivePage} = await import("../src/data/chat.ts");
  const schedules = CHAT_NAV_ITEMS.find(item => item.label === "定时任务");
  assert.equal(schedules.href, "/schedules");
  assert.deepEqual(resolveChatActivePage(schedules.href, ""), {kind: schedules.id});
  assert.equal(CHAT_NAV_ITEMS.some(item => item.href === "/tasks"), false);
});

test("project conversations and their artifacts use the same workspace", async () => {
  const {projectAt, artifactPage, threadProject} = await import("../src/lib/projects.ts");
  const project = "proj-" + "a".repeat(32);
  const thread = project + "-" + "b".repeat(32);
  assert.equal(threadProject(thread), project);
  assert.equal(projectAt("/" + thread), project);
  assert.equal(projectAt(artifactPage(project)), project);
  for (const path of ["/projects", "/artifacts", "/schedules", "/proj-invalid"]) {
    assert.equal(projectAt(path), undefined);
  }
});

test("chat cards retain the last delivery per path, warnings and changed revisions", () => {
  resetRunState();
  const row = reply("activity", null);
  const tool = (name, data) => ({id: name, name, output: JSON.stringify(data)});
  row.tools = [tool("write", {path: "a.md", version: 1, artifactId: 11})];
  assert.equal(toUiMessages([row])[0].fileGroup.files[0].artifactId, 11);
  const edit = tool("edit", {path: "a.md", version: 2, artifactId: 12});
  const changed = {...row, tools: [...row.tools, edit]};
  assert.equal(toUiMessages([changed])[0].fileGroup.files[0].artifactId, 12);
  const items = [
    {kind: "file", target: "a.md", label: "报告", version: 2, artifactId: 12},
    {kind: "file", target: ".tmp/shot.png", archiveError: "空间不足", temporaryDays: 7},
    {kind: "file", target: "old.txt", version: 1},
  ];
  const cards = tool("present_files", {kind: "present_files", items});
  const [only] = toUiMessages([{...changed, tools: [...changed.tools, cards]}]);
  assert.deepEqual(only.fileGroup.files, [
    {path: "a.md", name: "报告", version: 2, artifactId: 12},
    {path: ".tmp/shot.png", name: "shot.png", archiveError: "空间不足", temporaryDays: 7},
    {path: "old.txt", name: "old.txt", version: 1},
  ]);
});

test("project previews and downloads stay on the requested archive revision", async (t) => {
  const {artifactPreview, versionPreviewUrl, versionUrl} = await import("../src/lib/artifacts.ts");
  const project = "proj-" + "a".repeat(32);
  globalThis.window = {location: {pathname: "/" + project + "-" + "b".repeat(32)}};
  t.after(() => {delete globalThis.window;});
  const path = "收入 #1.csv";
  const revision = {version: 1, artifactId: 41};
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({...revision, path, size: 5}));
  const file = await artifactPreview(path, revision);
  const url = new URL(fetcher.mock.calls[0].arguments[0], "http://localhost");
  assert.equal(url.pathname, "/agent/artifacts/preview/1");
  assert.deepEqual(Object.fromEntries(url.searchParams), {path, project, artifactId: "41"});
  assert.equal(versionUrl(file.artifactId), "/agent/artifacts/41?project=" + project);
  assert.equal(versionPreviewUrl(file.artifactId, false), "/agent/artifacts/41?inline=1&project=" + project);
  assert.equal(versionPreviewUrl(file.artifactId, true), "/agent/artifacts/41/pdf?project=" + project);
  fetcher.mock.mockImplementation(async () => Response.json({path, size: 5, version: 1}));
  await assert.rejects(artifactPreview(path, revision), /归档版本/);
});

test("stopping before any answer keeps the last question retryable without inventing a reply", async () => {
  const {applyAguiEvent, toAguiHistory} = await import("../src/lib/agui-chat.ts");
  for (const phase of ["pending", "thinking", "partial", "completed"]) {
    resetRunState();
    const question = {...reply("u2", null, "继续"), role: "user", backendText: "继续\n@uploads/收入.csv"};
    const history = [{...reply("u1", null, "开始"), role: "user"}, reply("a1", null, "旧答复"), question];
    let messages = [...history, {...reply("a2", null), status: "streaming"}];
    messages = applyAguiEvent(messages, {type: "RUN_STARTED", runId: "r2"});
    if (phase === "thinking") {
      messages = applyAguiEvent(messages, {type: "REASONING_START", messageId: "think"});
      messages = applyAguiEvent(messages, {type: "REASONING_CONTENT", messageId: "think", delta: "..."});
    } else if (phase === "partial") {
      messages = applyAguiEvent(messages, {type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "开头"});
    }
    const stopped = applyAguiEvent(messages, {
      type: "RUN_FINISHED", runId: "r2", outcome: {type: phase === "completed" ? "stop" : "cancelled"},
    });
    assert.equal(Boolean(stopped.at(-1).stoppedBeforeAnswer), phase === "pending" || phase === "thinking", phase);
    if (phase === "partial") assert.equal(toUiMessages(stopped).at(-1).actions, "full");
    else assert.deepEqual(toAguiHistory(stopped), toAguiHistory(history));
  }
});

test("session probe distinguishes an expired session from an unavailable backend", async (t) => {
  const {authApi} = await import("../src/lib/api.ts");
  const probe = t.mock.method(globalThis, "fetch", async () =>
    Response.json({user: null}, {status: 401}),
  );
  assert.deepEqual(await authApi.me(), {user: null});
  probe.mock.mockImplementation(async () => new Response("Unavailable", {status: 503}));
  await assert.rejects(authApi.me());
  probe.mock.mockImplementation(async () => new Response("Invalid reply"));
  await assert.rejects(authApi.me());
  const user = {id: "test", name: "Test", createdAt: "2026-01-01"};
  probe.mock.mockImplementation(async () => Response.json({user}));
  assert.deepEqual(await authApi.me(), {user});
});

test("tool-only activity survives replay without exposing tool payloads or duplicating the avatar", () => {
  resetRunState();
  const activity = reply("act", null);
  activity.tools = [
    {id: "a", name: "read", input: {path: "uploads/sales.csv"}, state: "output-available", output: "private contents"},
    {id: "b", name: "exec", argsText: "private command", state: "output-available", output: '{"exitCode":1}'},
    {id: "c", name: "write", state: "input-available"},
  ];
  const answer = reply("answer", null, "Done");
  const [row, final] = toUiMessages([activity, answer]);
  assert.equal(row.showAvatar, true);
  assert.equal(final.showAvatar, false);
  assert.deepEqual(row.execution.map(step => step.state), ["returned", "failed", "incomplete"]);
  assert.equal(row.execution[0].detail, "sales.csv");
  assert.doesNotMatch(JSON.stringify(row.execution), /private|uploads/);
  assert.equal(toUiMessages([activity, {...answer, text: "Edited"}])[0], row);
});

test("timeline follows approvals and does not leave a live spinner after stop", () => {
  resetRunState();
  const activity = reply("act", null);
  activity.tools = [
    {id: "a", name: "exec", state: "requires-action"},
    {id: "b", name: "read", state: "input-available"},
  ];
  const [live] = toUiMessages([{...activity, status: "streaming"}]);
  assert.deepEqual(live.execution.map(step => step.state), ["waiting", "running"]);
  const [stopped] = toUiMessages([activity]);
  assert.deepEqual(stopped.execution.map(step => step.state), ["incomplete", "incomplete"]);
});

test("rejected and timed-out commands are not successful steps", () => {
  resetRunState();
  const activity = reply("act", null);
  activity.tools = [{rejected: true, exitCode: null}, {timedOut: true}, {exitCode: 0}]
    .map((result, i) => ({id: String(i), name: "exec", state: "output-available", output: JSON.stringify(result)}));
  const [row, answer] = toUiMessages([
    {...activity, runStartedAt: 50, runEndedAt: 450},
    reply("answer", null, "Done"),
  ]);
  assert.deepEqual(row.execution.map(step => step.state), ["rejected", "timeout", "returned"]);
  assert.equal(row.runStartedAt, 50);
  assert.equal(row.runEndedAt, 450);
  assert.equal(answer.runStartedAt, undefined);
});

test("web activity groups adjacent calls without exposing queries, credentials or URLs", async () => {
  const {executionGroups, executionSteps} = await import("../src/lib/execution-steps.ts");
  const search = {name: "webSearch", state: "output-available", input: {query: "private"},
    output: JSON.stringify([{url: "https://www.example.org/private?token=private", snippet: "private"}])};
  const read = {name: "fetchWeb", input: {url: "https://user:private@example.net/private"}, state: "input-available"};
  const steps = executionSteps([search, search, read, read, {...read, state: "output-error"},
    {...read, state: "output-error"}, search].map((step, i) => ({...step, id: String(i)})), true);
  assert.deepEqual(executionGroups(steps).map(group => group.length), [2, 2, 1, 1, 1]);
  assert.equal(steps[0].detail, "example.org");
  assert.equal(steps[2].detail, "example.net");
  assert.doesNotMatch(JSON.stringify(steps), /private|https:|token=/);
});

test("web failures show safe reasons while successful truncated pages remain successful", async () => {
  const {executionSteps} = await import("../src/lib/execution-steps.ts");
  const notes = ["HTTP 403", "HTTP 404", "HTTP 504", "fetch failed: timed out: private",
    "page unreachable or blocked (too small / no readable text)", "private details", "content truncated to 100 chars"];
  const steps = executionSteps(notes.map((note, i) => ({
    id: String(i), name: "fetchWeb", state: "output-available",
    output: JSON.stringify({note, ok: i === 6, content: "private page"}),
  })), false);
  assert.deepEqual(steps.map(step => step.reason), ["访问受限", "网页不存在", "访问超时", "访问超时",
    "未获取到可读内容", "读取失败", undefined]);
  assert.equal(steps[6].state, "returned");
  assert.doesNotMatch(JSON.stringify(steps), /private/);
});

test("source cards include only cited, fetched originals", () => {
  resetRunState();
  const row = reply("activity", null, "", true);
  const url = "https://agency.example.org/notice";
  const archive = "https://example.org/archive";
  const hits = "https://example.org/hits";
  row.tools.push(
    {id: "search", name: "webSearch", output: JSON.stringify([{url: hits}])},
    {id: "unrelated", name: "fetchWeb", output: JSON.stringify({ok: true, url: hits + "/other", content: "irrelevant"})},
    {id: "page", name: "fetchWeb", output: JSON.stringify({ok: true, finalUrl: url, content: "original"})},
    {id: "multi", name: "domain_search", output: JSON.stringify({sources: [
      {source: "web", fetched: true, url: archive, evidence: "full text"},
      {source: "offline", fetched: false, url: hits, snippet: "offline"},
    ]})},
  );
  const rejected = toUiMessages([row, reply("no", null, "无法核实")]);
  assert.ok(rejected.every(m => !m.sourceGroup));
  const rows = toUiMessages([row, reply("ok", null, `[A](${url}) [B](${archive}) [C](${hits})`)]);
  assert.deepEqual(rows.flatMap(m => m.sourceGroup?.sources.map(s => s.url) ?? []), [url, archive]);
});
