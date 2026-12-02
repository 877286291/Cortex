"use client";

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
  | {
      type: "RUN_STARTED";
      threadId: string;
      runId: string;
      protocolVersion?: string;
      input?: unknown;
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
      /** Wall-clock start of the run's thinking block — used only when no
       *  REASONING_START opened the timer earlier, so narration-only runs
       *  keep their real "思考了 N 秒" across a page-refresh replay. */
      metadata?: {reasoningStartedAt?: number};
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
       *  "思考了 N 秒" timer with the real time on replay (narration-only
       *  runs have no REASONING_END carrying it). Ignored when the timer is
       *  already closed. */
      metadata?: {mastra?: {finishReason?: string}; reasoningEndedAt?: number};
    }
  | {type: "RUN_ERROR"; message: string; metadata?: {reasoningEndedAt?: number}};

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

export interface RunInput {
  threadId: string;
  runId: string;
  messages: AguiMessage[];
  /** Composer "自动授权" toggle: when true the backend runs gated tools
   *  (exec) without the in-chat approval card for this run. */
  autoApprove?: boolean;
}

// ── Low-level envelope + SSE ───────────────────────────────────────────────

/** POST one single-route envelope and stream the SSE events back via onEvent. */
export async function streamEnvelope(
  method: string,
  body: Record<string, unknown>,
  onEvent: (ev: AguiEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/copilotkit", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({method, body}),
    signal,
  });

  if (!res.ok || !res.body) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    throw new Error(`后端请求失败 (${res.status})${detail ? `：${detail}` : ""}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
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
          onEvent(JSON.parse(payload) as AguiEvent);
        } catch {
          // ignore partial / keepalive frames
        }
      }
    }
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
  async stop(threadId: string): Promise<void> {
    try {
      await fetch("/copilotkit", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({method: "agent/stop", body: {threadId}}),
      });
    } catch {
      // best effort — the local AbortSignal already cuts the stream
    }
  },
};

// ── Skills ─────────────────────────────────────────────────────────────────
/** One invocable skill (GET /agent/skills): builtin (backend) or custom (workspace). */
export interface SkillInfo {
  name: string;
  description: string;
  source: "builtin" | "custom";
}

export const skillsApi = {
  /** Builtin + the user's workspace skills — feeds the composer's `/` menu. */
  async list(): Promise<SkillInfo[]> {
    const res = await fetch("/agent/skills");
    const data = (await res.json().catch(() => null)) as
      | {skills?: SkillInfo[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取技能列表失败 (${res.status})`);
    return data?.skills ?? [];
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
  me(): Promise<{user: CortexUser | null}> {
    // 401 -> {user:null} is a valid "not logged in" answer, not an error.
    // Bounded by a timeout: a stale pooled socket (server restarts) can hang
    // the fetch forever, which would pin the app on the "checking login"
    // overlay with no way out — failing fast lets AuthGate redirect to /login.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    return fetch("/auth/me", {signal: controller.signal})
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as {user: CortexUser | null} | null;
        return {user: data?.user ?? null};
      })
      .finally(() => clearTimeout(timer));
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

/** Result of a one-shot shell command in the user workspace (POST /workspace/me/exec). */
export interface WorkspaceExecResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export const workspaceApi = {
  /** Personalized new-chat starter prompts (backend picks from history + workspace). */
  async suggestions(): Promise<Suggestion[]> {
    const res = await fetch("/workspace/me/suggestions");
    const data = (await res.json().catch(() => null)) as
      | {suggestions?: Suggestion[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取建议失败 (${res.status})`);
    return data?.suggestions ?? [];
  },
  /** List the user's workspace directory tree. */
  async tree(depth?: number): Promise<WorkspaceTreeNode[]> {
    const qs = depth ? `?depth=${depth}` : "";
    const res = await fetch(`/workspace/me/tree${qs}`);
    const data = (await res.json().catch(() => null)) as
      | {tree?: WorkspaceTreeNode[]; error?: string}
      | null;
    if (!res.ok) throw new Error(data?.error ?? `获取目录失败 (${res.status})`);
    return data?.tree ?? [];
  },
  /** Preview a workspace file by relative path (text only, ≤200KB). */
  async file(path: string): Promise<WorkspaceFilePreview> {
    const res = await fetch(`/workspace/me/file?path=${encodeURIComponent(path)}`);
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
  downloadUrl(path: string): string {
    return `/workspace/me/file?path=${encodeURIComponent(path)}&download=1`;
  },
  /** Same-origin inline URL: browser renders the file in place (images / PDF). */
  previewUrl(path: string, opts?: {raw?: boolean}): string {
    // raw=1 → the original file bytes (client-side sheet parsing);
    // default → Office files come back as a converted PDF.
    const raw = opts?.raw ? "&raw=1" : "";
    return `/workspace/me/file?path=${encodeURIComponent(path)}&inline=1${raw}`;
  },
  /** Run a one-shot shell command inside the user's isolated workspace. */
  async exec(command: string, timeoutMs?: number): Promise<WorkspaceExecResult> {
    const res = await fetch("/workspace/me/exec", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({command, timeoutMs}),
    });
    const data = (await res.json().catch(() => null)) as
      | (WorkspaceExecResult & {error?: string})
      | null;
    if (!res.ok || !data) throw new Error(data?.error ?? `命令执行失败 (${res.status})`);
    return data;
  },
  /** Upload a file into the user's workspace; returns its relative path. */
  async uploadFile(file: File): Promise<{path: string}> {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch("/workspace/me/files", {method: "POST", body: form});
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
    destDir = "",
  ): Promise<{count: number; bytes: number; paths: string[]}> {
    const form = new FormData();
    for (const {file, relPath} of files) {
      form.append("files", file, relPath);
    }
    const qs = destDir ? `?path=${encodeURIComponent(destDir)}` : "";
    const res = await fetch(`/workspace/me/files/upload${qs}`, {method: "POST", body: form});
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; count?: number; bytes?: number; paths?: string[]; error?: string}
      | null;
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error ?? `上传失败 (${res.status})`);
    }
    return {count: data.count ?? 0, bytes: data.bytes ?? 0, paths: data.paths ?? []};
  },
  /** Create an empty file in the user's workspace: { path: "rel/path.txt" }. */
  async createFile(path: string): Promise<{path: string}> {
    const res = await fetch("/workspace/me/files/create", {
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
  async createDir(path: string): Promise<{path: string}> {
    const res = await fetch("/workspace/me/files/dir", {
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
  async deleteFile(path: string): Promise<{path: string}> {
    const res = await fetch(`/workspace/me/files?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
    const data = (await res.json().catch(() => null)) as
      | {ok?: boolean; path?: string; error?: string}
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? `删除失败 (${res.status})`);
    return {path: data.path ?? path};
  },
  /** Move a file or directory inside the user's workspace: { from, to }. */
  async moveFile(from: string, to: string): Promise<{from: string; to: string}> {
    const res = await fetch("/workspace/me/files/move", {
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
