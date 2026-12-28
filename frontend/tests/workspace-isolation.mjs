// Run with Node 22.15+ via node --test tests/workspace-isolation.mjs.
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../data/chat" && context.parentURL?.endsWith("/threads.ts")) {
      return next("data:text/javascript,export const DEFAULT_AVATAR=''", context);
    }
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier)) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const {workspaceApi} = await import("../src/lib/api.ts");
const {currentProject} = await import("../src/lib/projects.ts");
const {loadThreadMetas, recoverThreadMetas, saveThreadMetas} = await import("../src/lib/threads.ts");
const {setPendingChat, takePendingChat, clearPendingChats} = await import("../src/lib/pending-chat.ts");

function browser(t, pathname = "/new") {
  const storage = new Map();
  globalThis.window = {
    location: {pathname},
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  };
  t.after(() => {delete globalThis.window;});
  return window;
}

const project = "proj-" + "a".repeat(32);

for (const from of ["me", project]) {
  test(`delayed deletes, moves and uploads keep their original scope (${from})`, async (t) => {
    const {location} = browser(t, from === "me" ? "/new" : "/projects/" + project);
    const scope = currentProject() ?? "me";
    const calls = [];
    const pending = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async (url, init) => {
      calls.push([init?.method ?? "GET", url]);
      if (calls.length === 1) await pending.promise;
      return Response.json({ok: true});
    });
    const batch = (async () => {
      await workspaceApi.deleteFile("first.csv", scope);
      await workspaceApi.deleteFile("report.csv", scope);
      await workspaceApi.moveFile("plan.txt", "archive/plan.txt", scope);
      await workspaceApi.createDir("uploads", scope);
      await workspaceApi.createFile("notes.txt", scope);
      await workspaceApi.uploadFiles([{file: new File(["1"], "a.txt"), relPath: "a.txt"}], "uploads", scope);
      await workspaceApi.exec("pwd", scope);
      await workspaceApi.tree(8, scope);
    })();
    location.pathname = from === "me" ? "/projects/" + project : "/projects";
    pending.resolve();
    await batch;
    const root = "/workspace/" + from;
    assert.deepEqual(calls, [
      ["DELETE", root + "/files?path=first.csv"],
      ["DELETE", root + "/files?path=report.csv"],
      ["POST", root + "/files/move"],
      ["POST", root + "/files/dir"],
      ["POST", root + "/files/create"],
      ["POST", root + "/files/upload?path=uploads"],
      ["POST", root + "/exec"],
      ["GET", root + "/tree?depth=8"],
    ]);
  });
}

const alice = {id: "t-first", title: "Alice topic", preview: "Alice reply", updatedAt: 123, modelId: "cortex"};

test("account changes isolate sidebar metadata and discard pending composer messages", (t) => {
  browser(t);
  saveThreadMetas("alice", [alice]);
  setPendingChat(alice.id, {text: "draft", files: []});
  clearPendingChats();
  assert.equal(takePendingChat(alice.id), undefined);
  assert.deepEqual(loadThreadMetas("bob"), []);
  saveThreadMetas("bob", []);
  assert.deepEqual(loadThreadMetas("alice"), [alice]);
  assert.deepEqual(loadThreadMetas(""), []);
});

test("rebuild a shared legacy cache once per account using only server-authorized summaries", async (t) => {
  const {localStorage} = browser(t);
  const signal = new AbortController().signal;
  const requests = t.mock.method(globalThis, "fetch", async () => Response.json({user: "bob", threads: []}));
  assert.equal(await recoverThreadMetas("bob", signal), null);
  assert.equal(requests.mock.callCount(), 0);
  localStorage.setItem("cortex.threads.v1", JSON.stringify([alice]));
  assert.deepEqual(loadThreadMetas("bob"), []);
  const bob = await recoverThreadMetas("bob", signal);
  assert.deepEqual(bob, []);
  assert.equal(localStorage.getItem("cortex.threads.v1"), null);
  saveThreadMetas("bob", bob);
  assert.equal(await recoverThreadMetas("bob", signal), null);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(requests.mock.calls[0].arguments[0], "/workspace/me/threads");
  requests.mock.mockImplementation(async () => Response.json({user: "alice", threads: [alice]}));
  assert.deepEqual(await recoverThreadMetas("alice", signal), [alice]);
  assert.deepEqual(loadThreadMetas("bob"), []);
});

test("ignore recovery for a different login, an aborted request or unavailable storage", async (t) => {
  const page = browser(t);
  page.localStorage.setItem("cortex.threads.v1", JSON.stringify([alice]));
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => Response.json({user: "alice", threads: [alice]}));
  assert.equal(await recoverThreadMetas("bob", controller.signal), null);
  const pending = recoverThreadMetas("alice", controller.signal);
  controller.abort();
  assert.equal(await pending, null);
  Object.defineProperty(page, "localStorage", {get() {throw new Error("disabled");}});
  saveThreadMetas("alice", [alice]);
  assert.deepEqual(loadThreadMetas("alice"), []);
  assert.equal(await recoverThreadMetas("alice", new AbortController().signal), null);
});
