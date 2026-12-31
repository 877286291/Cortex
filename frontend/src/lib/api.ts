"use client";

import type {Acceptance, TaskOptions, Usage} from "./tasks";
import {currentProject} from "./projects";

/**
 * Cortex backend client.
 *
 * The backend is a FastAPI app (port 4111) exposed same-origin through the
 * Next.js rewrites (`/copilotkit`, `/auth`, `/workspace`), so every call here
 * uses a relative path and the session cookie rides along automatically.
 */

// ── Types ──────────────────────────────────────────────────────────────────

export interface CortexUser {
  id: string;
  name: string;
  createdAt: string;
}

/** AG-UI events emitted by the backend over SSE (camelCase JSON). */
export type AguiEvent =
  | {type: "RUN_ATTACHED"; runId: string; replacing: boolean}
  | {
      type: "RUN_STARTED";
      threadId: string;
      runId: string;
      protocolVersion?: string;
      input?: unknown;
      /** Wall-clock start of the whole run (epoch ms) — drives the live
       *  "已运行 N 秒" indicator and survives replay. */
      metadata?: {runStartedAt?: number};
    }
  | {type: "TEXT_MESSAGE_START"; messageId: string; role: "user" | "assistant"}
  | {type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string}
  | {type: "TEXT_MESSAGE_END"; messageId: string}
  | {
      type: "REASONING_START";
      messageId: string;
      /** Wall-clock bounds (epoch ms) set by the backend — real on live runs
       *  AND carried verbatim in agent/connect replay, so "思考了 N 秒"
       *  survives a page refresh. */
      metadata?: {reasoningStartedAt?: number; reasoningEndedAt?: number; reasoningDurationMs?: number};
    }
  | {type: "REASONING_CONTENT"; messageId: string; delta: string}
  | {
      type: "REASONING_END";
      messageId: string;
      metadata?: {reasoningStartedAt?: number; reasoningEndedAt?: number; reasoningDurationMs?: number};
    }
  | {
      type: "TOOL_CALL_START";
      toolCallId: string;
      toolCallName: string;
      parentMessageId?: string;
      /** Wall-clock stamps of the turn's thinking (kept for compatibility;
       *  the client now renders each turn's preamble as a regular bubble,
       *  so no timer/fold logic consumes these). */
      metadata?: {reasoningStartedAt?: number; reasoningBlockId?: string | null};
    }
    | {type: "TOOL_CALL_ARGS"; toolCallId: string; delta: string}
  | {type: "TOOL_CALL_END"; toolCallId: string}
  | {type: "TOOL_CALL_RESULT"; messageId: string; toolCallId: string; content: string; role?: "tool"}
  | {type: "TOOL_APPROVAL_REQUEST"; toolCallId: string; toolCallName: string; args?: unknown}
  | {type: "TOOL_QUESTION_REQUEST"; toolCallId: string; toolCallName: string; args?: unknown}
  | {type: "TODO_UPDATE"; todos: TodoItem[]; remaining?: number}
  | {
      type: "RUN_FINISHED";
      threadId?: string;
      runId?: string;
      outcome?: {type: string};
      /** Wall-clock end of the run's thinking activity — closes the
       *  "思考了 N 秒" timer with the real time on replay. Ignored when the
       *  timer is already closed. */
      metadata?: {
        acceptance?: Acceptance;
        mastra?: {finishReason?: string};
        reasoningEndedAt?: number;
        /** Whole-run bounds (epoch ms) — the "耗时" indicator. */
        runStartedAt?: number;
        runEndedAt?: number;
        runDurationMs?: number;
        usage?: Usage;
      };
    }
  | {
      type: "RUN_ERROR";
      message: string;
      metadata?: {
        reasoningEndedAt?: number;
        runStartedAt?: number;
        runEndedAt?: number;
        runDurationMs?: number;
        usage?: Usage;
      };
    };

/** A message in the AG-UI history sent back to the backend on each run. */
export type AguiMessage =
  | {id: string; role: "user"; content: string}
  | {
      id: string;
      role: "assistant";
      content: string;
      toolCalls?: {id: string; function: {name: string; arguments: string}}[];
    }
  | {id: string; role: "tool"; toolCallId: string; name: string; content: string};

export interface RunInput extends TaskOptions {
  threadId: string;
  runId: string;
  messages: AguiMessage[];
  /** Composer "自动授权" toggle: when true the backend runs gated tools
   *  (exec) without the in-chat approval card for this run. */
  autoApprove?: boolean;
  webSearch?: boolean;
  /** Model pinned by the composer's picker (backend registry id); the backend
   *  uses it for the whole run and falls back to the deployment default when
   *  absent. */
  model?: string;
  /** Composer thinking picker: enable the model's reasoning (chat
   *  template's enable_thinking). */
  enableThinking?: boolean;
  /** Composer thinking picker: reasoning strength (backend registry:
   *  auto/low/medium/xhigh). Sent only when enableThinking is true. */
  thinkingEffort?: string;
  /**
   * Re-run of an existing turn (Regenerate button): the backend replaces the
   * previous reply in the replay history instead of recording a duplicate
   * user turn.
   */
  regenerate?: boolean;
  /** First user message after the answer being replaced. */
  regenerateBefore?: string;
}

// ── Low-level envelope + SSE ───────────────────────────────────────────────

/**
 * Dead-transport watchdog. While a run is in progress the backend emits a
 * `: keepalive` SSE comment every 10s (even across multi-minute approval
 * waits), so any total silence past this window means the transport itself
 * is dead — e.g. the proxy chain dropped the SSE connection after a run
 * crash, which would otherwise leave the composer in "running" forever.
 * 2min >> 10s keepalive, so a healthy (even slow) stream can't trip it.
 */
const STREAM_IDLE_TIMEOUT_MS = 120_000;

/** POST one single-route envelope and stream the SSE events back via onEvent. */
export async function streamEnvelope(
  method: string,
  body: Record<string, unknown>,
  onEvent: (ev: AguiEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal) {
    // An ALREADY-aborted signal never fires "abort" again — without this the
    // inner controller is never cancelled and the SSE stream is read forever
    // (e.g. the user switches threads so fast that the old connect is aborted
    // before this call even starts).
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onOuterAbort, {once: true});
  }

  let res: Response;
  try {
    res = await fetch("/copilotkit", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({method, body}),
      signal: ctrl.signal,
    });
  } catch (err) {
    // Both throws below happen before the read loop's try/finally, so the
    // outer listener has to come off here or it stays attached for the
    // signal's whole (long-lived) lifetime.
    if (signal) signal.removeEventListener("abort", onOuterAbort);
    throw err;
  }

  if (!res.ok || !res.body) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    if (signal) signal.removeEventListener("abort", onOuterAbort);
    throw new Error(`后端请求失败 (${res.status})${detail ? `：${detail}` : ""}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let awaitingEnd = method === "agent/run";

  let lastDataAt = Date.now();
  let idleAborted = false;
  const checkIdle = () => {
    if (!idleAborted && Date.now() - lastDataAt > STREAM_IDLE_TIMEOUT_MS) {
      idleAborted = true;
      ctrl.abort();
    }
  };
  const idleTimer = window.setInterval(checkIdle, 5_000);
  // Background tabs get their timers throttled or frozen (Safari freezes
  // them entirely), so the interval alone can miss the deadline while the
  // page is hidden. Re-check the moment the tab becomes visible again — the
  // instant the user comes back to a dead stream.
  document.addEventListener("visibilitychange", checkIdle);

  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      lastDataAt = Date.now();
      buffer += decoder.decode(value, {stream: true});

      // SSE frames are separated by a blank line: "data: {json}\n\n"
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of frame.split("\n")) {
          const t = line.trim();
          if (!t.startsWith("data:")) continue;
          const payload = t.slice(5).trim();
          if (!payload) continue;
          try {
            const ev = JSON.parse(payload) as AguiEvent;
            if (ev.type === "RUN_ATTACHED") awaitingEnd = true;
            if (ev.type === "RUN_FINISHED" || ev.type === "RUN_ERROR") awaitingEnd = false;
            onEvent(ev);
          } catch {
            // ignore partial / keepalive frames
          }
        }
      }
    }
    if (awaitingEnd) throw new TypeError("任务连接中断");
  } catch (err) {
    // Watchdog abort → a readable "connection died" error (NOT an
    // AbortError, so the caller doesn't treat it as the user pressing stop).
    if (idleAborted) throw new TypeError("任务连接超时");
    throw err;
  } finally {
    window.clearInterval(idleTimer);
    document.removeEventListener("visibilitychange", checkIdle);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export const agui = {
  /** Stream one agent turn. */
  run(input: RunInput, onEvent: (ev: AguiEvent) => void, signal?: AbortSignal): Promise<void> {
    return streamEnvelope("agent/run", input as unknown as Record<string, unknown>, onEvent, signal);
  },

  /** Replay a thread's stored history (in-memory frames, or the durable JSONL fallback). */
  connect(threadId: string, onEvent: (ev: AguiEvent) => void, signal?: AbortSignal): Promise<void> {
    return streamEnvelope(
      "agent/connect",
      {threadId, runId: newId("run")},
      onEvent,
      signal,
    );
  },

  /** Approve or reject a pending tool call (human-in-the-loop). */
  async decideApproval(threadId: string, toolCallId: string, approved: boolean): Promise<boolean> {
    const res = await fetch("/agent/tool-approval", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({threadId, toolCallId, approved}),
    });
    const data = (await res.json().catch(() => null)) as {ok?: boolean; error?: string} | null;
    if (!res.ok) throw new Error(data?.error ?? `授权请求失败 (${res.status})`);
    return Boolean(data?.ok);
  },

  /** Answer a pending multiple-choice question (question card on a tool row). */
  async decideQuestion(
    threadId: string,
    toolCallId: string,
    answer: {selected: string[]; custom?: string},
  ): Promise<boolean> {
    const res = await fetch("/agent/tool-question", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({threadId, toolCallId, answer}),
    });
    const data = (await res.json().catch(() => null)) as {ok?: boolean; error?: string} | null;
    if (!res.ok) throw new Error(data?.error ?? `回答提交失败 (${res.status})`);
    return Boolean(data?.ok);
  },

  /** Ask the backend to stop the active run for a thread. */
  async stop(threadId: string, runId?: string): Promise<boolean> {
    try {
      const res = await fetch("/copilotkit", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({method: "agent/stop", body: {threadId, runId}}),
      });
      return res.ok;
    } catch {
      return false;
    }
  },
};

// ── Skills ─────────────────────────────────────────────────────────────────
/** One skill (GET /agent/skills): builtin, custom (workspace), installed
 * (hidden per-user copy of a shared skill) or shared (marketplace entry). */
export interface SkillInfo {
  name: string;
  description: string;
  source: "builtin" | "custom" | "installed" | "shared";
  /** frontmatter `category:` id (picked at upload); absent → name-based default. */
  category?: string;
  /** shared: publisher's display name. */
  publisher?: string;
  /** shared: ISO-8601 publish time. */
  published_at?: string;
  /** shared: true when the acting user is the publisher. */
  mine?: boolean;
  /** custom: the user has a same-named published copy (re-publish = update). */
  has_published?: boolean;
  /** custom: someone else published a same-named shared skill (name is taken). */
  published_by_other?: boolean;
  /** installed: the owner re-published after this install (一键更新可用). */
  update_available?: boolean;
}

/** Shared-library mutation: publish/unpublish/install/uninstall/restore/update. */
async function skillMutate(
  name: string,
  segment: "publish" | "install" | "restore" | "update",
  method: "POST" | "DELETE",
): Promise<void> {
  const res = await fetch(`/agent/skills/${encodeURIComponent(name)}/${segment}`, {method});
  const data = (await res.json().catch(() => null)) as {message?: string; error?: string} | null;
  if (!res.ok) throw new Error(data?.message ?? data?.error ?? `操作失败 (${res.status})`);
}

export type SkillVersion = {
  id: string; timestamp: number; digest: string | null; name: string;
  description: string; body: string; files: string[];
};

export const skillsApi = {
  async versions(skill: SkillInfo): Promise<SkillVersion[]> {
    const res = await fetch(`/agent/skills/${encodeURIComponent(skill.name)}/versions?source=${skill.source}`, {cache: "no-store"});
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || "读取版本失败");
    return data.versions;
  },
  async rollback(skill: SkillInfo, version: string, expected: string) {
    const params = new URLSearchParams({source: skill.source, expected});
    const res = await fetch(`/agent/skills/${encodeURIComponent(skill.name)}/versions/${version}?${params}`, {method: "POST"});
    if (!res.ok) throw new Error((await res.json()).message || "恢复失败");
  },
  /** Builtin + custom + shared skills — feeds the composer's `/` menu and the Explore page. */
  async list(): Promise<SkillInfo[]> {
    const res = await fetch("/agent/skills");
    const data = (await res.json().catch(() => null)) as
      | {skills?: SkillInfo[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取技能列表失败 (${res.status})`);
    return data?.skills ?? [];
  },
  /** Publish the user's workspace skill to the shared library (all users). */
  publish(name: string): Promise<void> {
    return skillMutate(name, "publish", "POST");
  },
  /** Remove a shared skill from the library (publisher only). */
  unpublish(name: string): Promise<void> {
    return skillMutate(name, "publish", "DELETE");
  },
  /** Install a shared skill (hidden per-user dir; invocable from then on). */
  install(name: string): Promise<void> {
    return skillMutate(name, "install", "POST");
  },
  /** Remove the user's installed copy of a skill. */
  uninstall(name: string): Promise<void> {
    return skillMutate(name, "install", "DELETE");
  },
  /** Copy the published version back into the publisher's workspace (取回工作区). */
  restore(name: string): Promise<void> {
    return skillMutate(name, "restore", "POST");
  },
  /** Re-copy the current published version over the installed copy (一键更新). */
  update(name: string): Promise<void> {
    return skillMutate(name, "update", "POST");
  },
  /** Delete the user's own copy of a skill (hidden skill store). */
  async delete(name: string): Promise<void> {
    const res = await fetch(`/agent/skills/${encodeURIComponent(name)}`, {method: "DELETE"});
    const data = (await res.json().catch(() => null)) as {message?: string; error?: string} | null;
    if (!res.ok) throw new Error(data?.message ?? data?.error ?? `删除失败 (${res.status})`);
  },
  /** Full editable content of the user's own skill (Explore 编辑). */
  async get(name: string): Promise<{name: string; description: string; category: string | null; body: string}> {
    const res = await fetch(`/agent/skills/${encodeURIComponent(name)}`);
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; name?: string; description?: string; category?: string | null; body?: string; message?: string; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.message ?? data?.error ?? `读取失败 (${res.status})`);
    return {name: data!.name!, description: data!.description ?? "", category: data!.category ?? null, body: data!.body ?? ""};
  },
  /** Edit the user's own skill; `newName` renames it when different. */
  async save(
    name: string,
    payload: {create?: boolean; newName?: string; description: string; category: string; body: string},
  ): Promise<void> {
    const res = await fetch(`/agent/skills/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({name: payload.newName, ...payload}),
    });
    const data = (await res.json().catch(() => null)) as {message?: string; error?: string} | null;
    if (!res.ok) throw new Error(data?.message ?? data?.error ?? `保存失败 (${res.status})`);
  },
  /** Import a skill folder into the user's hidden skill store (Explore 上传技能). */
  async upload(
    name: string,
    files: {file: File; relPath: string}[],
  ): Promise<void> {
    const form = new FormData();
    form.append("name", name);
    for (const {file, relPath} of files) {
      form.append("files", file, relPath);
    }
    const res = await fetch("/agent/skills", {method: "POST", body: form});
    const data = (await res.json().catch(() => null)) as {ok?: boolean; message?: string; error?: string} | null;
    if (!res.ok) throw new Error(data?.message ?? data?.error ?? `上传失败 (${res.status})`);
  },
};

// ── Auth ───────────────────────────────────────────────────────────────────

interface AuthResponse {
  user: CortexUser;
  token: string;
}

async function authJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* 204 etc. */
  }
  if (!res.ok) {
    const message =
      (data as {error?: string} | null)?.error ?? `请求失败 (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export const authApi = {
  async me(signal?: AbortSignal): Promise<{user: CortexUser | null}> {
    // Only a confirmed 401 should send a signed-in browser back to /login.
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 10_000);
    signal?.addEventListener("abort", abort, {once: true});
    try {
      const response = await fetch("/auth/me", {signal: controller.signal});
      if (response.status === 401) return {user: null};
      if (!response.ok) throw new Error("无法确认登录状态");
      const data = await response.json();
      if (!data?.user?.id) throw new Error("无效的登录状态");
      return {user: data.user};
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  },
  login(username: string, password: string): Promise<CortexUser> {
    return authJson<AuthResponse>("/auth/login", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({username, password}),
    }).then((r) => r.user);
  },
  register(username: string, password: string, name: string): Promise<CortexUser> {
    return authJson<AuthResponse>("/auth/register", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({username, password, name}),
    }).then((r) => r.user);
  },
  async logout(): Promise<void> {
    await fetch("/auth/logout", {method: "POST"});
  },
};

// ── Workspace ──────────────────────────────────────────────────────────────

/** Fired (on `window`) whenever the workspace tree panel reloads with new content. */
export const WORKSPACE_TREE_CHANGED_EVENT = "cortex:workspace-tree-changed";

/** dataTransfer type on tree-row drags; the value is a workspace-relative path. */
export const WORKSPACE_REF_MIME = "application/x-cortex-ws-ref";

/** One step of the user's TODO checklist (wire format, mirrors backend stores.py). */
export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "done";
}

/**
 * A personalized starter prompt from GET /workspace/me/suggestions.
 * `kind` tells the UI which signal produced it (shown as a small tag):
 * recent conversation topic / workspace file / time-of-day habit / static pool.
 */
export interface Suggestion {
  id: string;
  kind: "recent" | "workspace" | "habit" | "generic";
  text: string;
}

/** One node of the user workspace directory tree (GET /workspace/me/tree). */
export interface WorkspaceTreeNode {
  name: string;
  type: "dir" | "file";
  size?: number;
  /** Server hint for initial expansion state (dirs only). */
  expanded?: boolean;
  children?: WorkspaceTreeNode[];
}

export interface WorkspaceFilePreview {
  path: string;
  size: number;
  /** Present for previewable text files (≤200KB). */
  content?: string;
  /** Present when the file cannot be previewed (binary / too large). */
  notice?: string;
}

/** Result of a shell command in the user workspace (POST /workspace/me/exec). */
export interface WorkspaceExecResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Live output chunk streamed from exec before the final result. */
export interface WorkspaceExecChunk {
  kind: "out" | "err";
  text: string;
}

export const workspaceApi = {
  /** Personalized new-chat starter prompts (backend picks from history + workspace). */
  async suggestions(): Promise<Suggestion[]> {
    const res = await fetch(`/workspace/${currentProject() ?? "me"}/suggestions`);
    const data = (await res.json().catch(() => null)) as
      | {suggestions?: Suggestion[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取建议失败 (${res.status})`);
    return data?.suggestions ?? [];
  },
  /** List the user's workspace directory tree. */
  async tree(depth?: number, scope = currentProject() ?? "me"): Promise<WorkspaceTreeNode[]> {
    const qs = depth ? `?depth=${depth}` : "";
    const res = await fetch(`/workspace/${scope}/tree${qs}`);
    const data = (await res.json().catch(() => null)) as
      | {tree?: WorkspaceTreeNode[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取目录失败 (${res.status})`);
    return data?.tree ?? [];
  },
  /** Preview a workspace file by relative path (text only, ≤200KB). */
  async file(path: string): Promise<WorkspaceFilePreview> {
    const res = await fetch(`/workspace/${currentProject() ?? "me"}/file?path=${encodeURIComponent(path)}`);
    const data = (await res.json().catch(() => null)) as
      | ({path?: string; size?: number; content?: string; notice?: string} & {error?: string})
      | null;
    if (!res.ok) {
      const err = new Error(data?.error ?? `读取文件失败 (${res.status})`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    return {
      path: data?.path ?? path,
      size: data?.size ?? 0,
      content: data?.content,
      notice: data?.notice,
    };
  },
  /** Same-origin download link for a workspace file. */
  downloadUrl(path: string, scope = currentProject() ?? "me"): string {
    return `/workspace/${scope}/file?path=${encodeURIComponent(path)}&download=1`;
  },
  /** Same-origin inline URL: browser renders the file in place (images / PDF). */
  previewUrl(path: string, opts?: {raw?: boolean}): string {
    // raw=1 → the original file bytes (client-side sheet parsing);
    // default → Office files come back as a converted PDF.
    const raw = opts?.raw ? "&raw=1" : "";
    return `/workspace/${currentProject() ?? "me"}/file?path=${encodeURIComponent(path)}&inline=1${raw}`;
  },
  // Mutations always require the scope of the originating view. A batch may
  // outlive that view, so never re-read the URL between requests.
  /** Run a shell command inside the user's isolated workspace.
   *
   * The backend streams output as SSE (`event: chunk`) as it arrives and
   * closes with `event: result` (same shape as before) or `event: error`.
   * `onChunk` receives live output so the terminal can echo it in real time.
   */
  async exec(
    command: string,
    scope: string,
    onChunk?: (chunk: WorkspaceExecChunk) => void,
    timeoutMs?: number,
  ): Promise<WorkspaceExecResult> {
    const res = await fetch(`/workspace/${scope}/exec`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({command, timeoutMs}),
    });
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => null)) as {error?: string} | null;
      throw new Error(data?.error ?? `命令执行失败 (${res.status})`);
    }
    const ctype = res.headers.get("content-type") ?? "";
    if (!ctype.includes("text/event-stream")) {
      // Non-streaming fallback (e.g. a proxy that rewrote the response).
      const data = (await res.json().catch(() => null)) as WorkspaceExecResult | null;
      if (!data) throw new Error("命令执行失败（空响应）");
      return data;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let result: WorkspaceExecResult | null = null;
    let streamError: string | null = null;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      buf += decoder.decode(value, {stream: true});
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
        }
        if (!dataLines.length) continue; // keepalive comment frame
        let payload: {kind?: string; text?: string; message?: string} &
          Partial<WorkspaceExecResult>;
        try {
          payload = JSON.parse(dataLines.join("\n"));
        } catch {
          continue;
        }
        if (event === "chunk" && onChunk && typeof payload.text === "string") {
          onChunk({kind: payload.kind === "err" ? "err" : "out", text: payload.text});
        } else if (event === "result") {
          result = payload as WorkspaceExecResult;
        } else if (event === "error") {
          streamError = payload.message ?? "命令执行失败";
        }
      }
    }
    if (streamError) throw new Error(streamError);
    if (!result) throw new Error("命令执行失败（未收到结果）");
    return result;
  },
  /** Upload a file into the user's workspace; returns its relative path. */
  async uploadFile(file: File, scope: string): Promise<{path: string}> {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(`/workspace/${scope}/files`, {method: "POST", body: form});
    let data: {ok?: boolean; path?: string; error?: string} | null = null;
    try {
      data = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok || !data?.ok || !data.path) {
      throw new Error(data?.error ?? `上传失败 (${res.status})`);
    }
    return {path: data.path};
  },
  /**
   * Upload files (optionally a whole folder) into a workspace directory.
   * `relPath` carries the folder-relative structure (from webkitRelativePath);
   * `destDir` is the target directory ("" = workspace root).
   */
  async uploadFiles(
    files: {file: File; relPath: string}[],
    destDir: string,
    scope: string,
  ): Promise<{count: number; bytes: number; paths: string[]}> {
    const form = new FormData();
    for (const {file, relPath} of files) {
      form.append("files", file, relPath);
    }
    const qs = destDir ? `?path=${encodeURIComponent(destDir)}` : "";
    const res = await fetch(`/workspace/${scope}/files/upload${qs}`, {method: "POST", body: form});
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; count?: number; bytes?: number; paths?: string[]; error?: string}
      | null;
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error ?? `上传失败 (${res.status})`);
    }
    return {count: data.count ?? 0, bytes: data.bytes ?? 0, paths: data.paths ?? []};
  },
  /** Create an empty file in the user's workspace: { path: "rel/path.txt" }. */
  async createFile(path: string, scope: string): Promise<{path: string}> {
    const res = await fetch(`/workspace/${scope}/files/create`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({path}),
    });
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; path?: string; error?: string}
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? `创建文件失败 (${res.status})`);
    return {path: data.path ?? path};
  },
  /** Create a directory in the user's workspace: { path: "rel/newdir" }. */
  async createDir(path: string, scope: string): Promise<{path: string}> {
    const res = await fetch(`/workspace/${scope}/files/dir`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({path}),
    });
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; path?: string; error?: string}
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? `创建文件夹失败 (${res.status})`);
    return {path: data.path ?? path};
  },
  /** Delete a file or directory (recursively) from the user's workspace. */
  async deleteFile(path: string, scope: string): Promise<{path: string}> {
    const res = await fetch(`/workspace/${scope}/files?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; path?: string; error?: string}
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? `删除失败 (${res.status})`);
    return {path: data.path ?? path};
  },
  /** Move a file or directory inside the user's workspace: { from, to }. */
  async moveFile(from: string, to: string, scope: string): Promise<{from: string; to: string}> {
    const res = await fetch(`/workspace/${scope}/files/move`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({from, to}),
    });
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; from?: string; to?: string; error?: string}
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? `移动失败 (${res.status})`);
    return {from: data.from ?? from, to: data.to ?? to};
  },
  /** Delete one conversation thread from the backend store. */
  async deleteThread(threadId: string): Promise<{deleted: number}> {
    const res = await fetch(`/workspace/me/threads/${encodeURIComponent(threadId)}`, {
      method: "DELETE",
    });
    const data = (await res.json().catch(() => null)) as {deleted?: number; error?: string} | null;
    if (!res.ok) throw new Error(data?.error ?? `删除失败 (${res.status})`);
    return {deleted: data?.deleted ?? 0};
  },
  /** Delete all conversation threads from the backend store. */
  async clearThreads(): Promise<{deleted: number}> {
    const res = await fetch("/workspace/me/threads", {method: "DELETE"});
    const data = (await res.json().catch(() => null)) as {deleted?: number; error?: string} | null;
    if (!res.ok) throw new Error(data?.error ?? `清空失败 (${res.status})`);
    return {deleted: data?.deleted ?? 0};
  },
};
