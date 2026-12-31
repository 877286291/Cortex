"use client";

import type {ChatStatus} from "@heroui-pro/react";

import type {TaskOptions, Usage} from "../lib/tasks";
import type {AguiMessage} from "../lib/api";
import type {LiveMessage} from "../lib/agui-chat";
import {agui, workspaceApi} from "../lib/api";
import {
  applyAguiEvent,
  clearStaleApprovals,
  deriveThreadMeta,
  finalizeAll,
  resetRunState,
  setToolState,
  toAguiHistory,
} from "../lib/agui-chat";
import {threadProject} from "../lib/projects";
import {getWebSearch} from "../lib/web-search";
import {getAutoApprove} from "../lib/auto-approve";
import {getModelChoice} from "../lib/model-choice";
import {thinkingRunFields} from "../lib/thinking-choice";
import {useCortex} from "../lib/cortex-context";
import {takePendingChat} from "../lib/pending-chat";
import {useCallback, useEffect, useRef, useState} from "react";

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export interface UseCortexChatResult {
  /** Live messages in display order. */
  messages: LiveMessage[];
  /** Composer status: ready / submitted / streaming / error. */
  status: ChatStatus;
  /** Last transport/run error (null when healthy). */
  error: string | null;
  /** True while the thread history is being replayed from the backend. */
  replaying: boolean;
  usage?: Usage;
  send: (text: string, files: File[], options?: TaskOptions) => Promise<void>;
  /** Omit the answer ID to retry a stopped last turn. */
  regenerate: (answerId?: string) => Promise<void>;
  stop: () => void;
  /** Approve/reject a pending tool call (Approve/Reject card on a tool row). */
  decideApproval: (toolCallId: string, approved: boolean) => void;
  /** Answer a pending multiple-choice question (question card on a tool row). */
  decideQuestion: (toolCallId: string, answer: {selected: string[]; custom?: string}) => void;
}

/**
 * One conversation bound to a backend thread id.
 *
 * - On mount / thread switch: replay stored history via `agent/connect`.
 * - `send`: appends the user turn, uploads attachments into the workspace,
 *   streams `agent/run` and folds AG-UI events into `messages`.
 * - `stop`: requests cancellation and waits for the terminal event.
 */
export function useCortexChat(threadId: string): UseCortexChatResult {
  const {touchThread} = useCortex();
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [status, setStatus] = useState<ChatStatus>("ready");
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<Usage>();
  const [connection, reconnect] = useState(0);
  const retries = useRef(0);
  const [replaying, setReplaying] = useState(true);

  // Working buffer: SSE frames can arrive several per network chunk and are
  // processed synchronously, so the buffer (not the React state / a ref synced
  // by an effect) is the source of truth between events.
  const messagesRef = useRef<LiveMessage[]>([]);
  const runAbortRef = useRef<AbortController | null>(null);
  const threadRef = useRef(threadId);
  const sendRef = useRef<(text: string, files: File[], options?: TaskOptions) => Promise<void>>(async () => undefined);

  useEffect(() => {
    threadRef.current = threadId;
  }, [threadId]);

  const update = useCallback((next: LiveMessage[]) => {
    messagesRef.current = next;
    setMessages(next);
  }, []);

  const finalizeRun = useCallback(
    (finalStatus: ChatStatus) => {
      update(finalizeAll(messagesRef.current));
      setStatus(finalStatus);
      // Persist sidebar metadata from the finished conversation.
      const all = messagesRef.current;
      if (all.some((m) => m.role === "user")) {
        const {title, preview} = deriveThreadMeta(all);
        touchThread(threadRef.current, title, preview);
      }
    },
    [touchThread, update],
  );

  // ── Replay the thread when it changes ─────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let attached = false;
    let replacing = false;
    let rollback = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    // Cut any run that was in flight for the previous thread.
    runAbortRef.current?.abort();
    runAbortRef.current = null;

    // Reset the conversation state for the newly opened thread — including
    // the reducer's run-scoped state (a stale runId/index from the previous
    // thread must not bleed into this thread's replay).
    resetRunState();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state reset tied to the external thread-id input
    update([]);
    setUsage(undefined);
    setStatus("ready");
    setError(null);
    setReplaying(true);

    // Buffered replay: frames are folded into the working ref WITHOUT
    // setMessages. Committing once per frame re-rendered the whole ChatPage
    // (5× O(n) scans + the tiptap composer) for every frame of the thread's
    // history — that's what reopening a long conversation looked like: slow
    // per-turn "typing", every row streaming with shimmer, and a
    // smooth-scroll jolt as each row appeared. The backend's replay stream
    // is coalesced and local, so it normally finishes before the first
    // throttled flush and the conversation simply appears at once (all rows
    // finalized → content-visibility + the completed-body Markdown memo
    // apply). The 400ms flush is only a safety net for a slow backend.
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      if (!cancelled) setMessages(messagesRef.current);
    };

    agui
      .connect(
        threadId,
        (ev) => {
          if (cancelled) return;
          if (attached && (ev.type === "RUN_FINISHED" || ev.type === "RUN_ERROR")) setUsage(ev.metadata?.usage);
          if (ev.type === "RUN_ATTACHED") {
            attached = true;
            replacing = ev.replacing;
            setStatus("streaming");
            setReplaying(false);
            return;
          }
          if (attached && replacing && (ev.type === "RUN_ERROR" ||
              (ev.type === "RUN_FINISHED" && ev.outcome?.type === "cancelled"))) rollback = true;
          messagesRef.current = applyAguiEvent(messagesRef.current, ev);
          if (flushTimer == null) flushTimer = setTimeout(flush, 400);
        },
        controller.signal,
      )
      .then(() => {
        if (cancelled) return;
        if (flushTimer != null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        retries.current = 0;
        if (rollback) {
          reconnect((n) => n + 1);
          return;
        }
        setStatus("ready");
        update(clearStaleApprovals(finalizeAll(messagesRef.current)));
        setReplaying(false);
        // A first turn stashed by the /new page rides along with the navigation.
        const pending = takePendingChat(threadId);
        if (pending) void sendRef.current(pending.text, pending.files, pending.options);
      })
      .catch((err: unknown) => {
        if (flushTimer != null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (cancelled || isAbortError(err)) return;
        if (err instanceof TypeError && retries.current < 3) {
          retryTimer = setTimeout(() => reconnect((n) => n + 1), 1000 * 2 ** retries.current++);
          setError("连接中断，正在重新连接…");
          return;
        }
        setStatus("ready");
        setError(err instanceof Error ? err.message : "无法连接后端，请确认服务已启动。");
        setReplaying(false);
      });

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      if (flushTimer != null) clearTimeout(flushTimer);
      controller.abort();
    };
  }, [threadId, update, connection]);

  // Abort an in-flight run when the page unmounts. Without this the SSE keeps
  // being read (and update()/setStatus() keep firing) until the BACKEND run
  // finishes — which for an approval-waiting or long skill task can be many
  // minutes of wasted traffic on a component that no longer exists.
  useEffect(() => () => {
    runAbortRef.current?.abort();
    runAbortRef.current = null;
  }, []);

  // ── Stream one run into the working buffer (shared by send/regenerate) ───
  const startRun = useCallback(
    (history: AguiMessage[], opts: {options?: TaskOptions; previous?: LiveMessage[]; suffix?: LiveMessage[]} = {}) => {
      const controller = new AbortController();
      setUsage(undefined);
      runAbortRef.current = controller;
      let started = false;
      let completed = false;
      let failure = "重新生成未完成，已保留原回复。";
      const restore = () => {
        if (!opts.previous || completed) return false;
        update(opts.previous);
        setError(failure);
        setStatus("ready");
        return true;
      };

      // If the user navigated to another thread, this stream is stale:
      // it must not write into the new thread's buffer or meta.
      const isStale = () => threadRef.current !== threadId || runAbortRef.current !== controller;

      return agui.run(
        {
          threadId,
          runId: newId("run"),
          messages: history,
          budget: opts.options?.budget,
          learning: opts.options?.learning,
          autoApprove: getAutoApprove(),
          webSearch: getWebSearch(),
          // Model pinned by the composer's picker at send time.
          model: getModelChoice(),
          // Thinking controls from the composer's picker at send time: "off"
          // disables the model's reasoning; an effort level turns it on at
          // that strength (the effort is only sent when thinking is on).
          ...thinkingRunFields(),
          regenerate: Boolean(opts.previous),
          regenerateBefore: opts.suffix?.[0]?.id,
        },
        (ev) => {
          // A stale stream (user navigated away) must not write into the
          // new thread's buffer — TODO_UPDATE included, since the card is
          // per-thread now.
          if (isStale()) return;
          if (ev.type === "RUN_FINISHED" || ev.type === "RUN_ERROR") setUsage(ev.metadata?.usage);
          if (ev.type === "RUN_FINISHED") completed = ev.outcome?.type !== "cancelled";
          if (ev.type === "RUN_ERROR") failure = ev.message;
          if (!started) {
            started = true;
            setStatus("streaming");
          }
          // The reducer appends to the active turn. Keep later turns visible
          // but outside its search for placeholders, tools and run timing.
          const suffix = opts.suffix;
          const current = messagesRef.current;
          const active = suffix?.length ? current.slice(0, -suffix.length) : current;
          const next = applyAguiEvent(active, ev);
          update(suffix?.length ? next.concat(suffix) : next);
        },
        controller.signal,
      ).then(
        () => {
          if (!isStale() && !restore()) finalizeRun("ready");
        },
        (err: unknown) => {
          if (isStale()) return;
          if (err instanceof TypeError && started) {
            reconnect((n) => n + 1);
            return;
          }
          if (restore()) return;
          if (isAbortError(err)) {
            // User pressed stop: keep what we have, mark it complete.
            finalizeRun("ready");
            return;
          }
          const message = err instanceof Error ? err.message : "运行失败，请重试。";
          // Keep the composer usable (ready) — the banner shows the failure.
          setError(message);
          setStatus("ready");
          // Surface the error on the streaming bubble.
          update((() => {
            const all = messagesRef.current;
            const idx = all.length - 1;
            if (idx >= 0 && all[idx].role === "assistant" && all[idx].status === "streaming") {
              const next = all.slice();
              next[idx] = {...next[idx], status: "error", error: message, text: next[idx].text || `（运行出错：${message}）`};
              return next;
            }
            return finalizeAll(all);
          })());
        },
      ).finally(() => {
        if (runAbortRef.current === controller) runAbortRef.current = null;
      });
    },
    [threadId, update, finalizeRun],
  );

  // ── Send a user turn ──────────────────────────────────────────────────────
  const send = useCallback(
    async (text: string, files: File[], options?: TaskOptions) => {
      const trimmed = text.trim();
      if (status !== "ready" || (!trimmed && !files.length)) return;

      const userMsg: LiveMessage = {
        id: newId("user"),
        role: "user",
        text: trimmed,
        attachments: files.map((f) => ({name: f.name, mimeType: f.type || undefined})),
        tools: [],
        reasoningPhases: [],
        status: "complete",
      };

      // Upload attachments into the workspace; the agent can then read them.
      let backendText = trimmed;
      if (files.length) {
        const refs: string[] = [];
        try {
          for (const file of files) {
            const {path} = await workspaceApi.uploadFile(file, threadProject(threadId) ?? "me");
            refs.push(`@${path}`);
          }
          if (refs.length) {
            backendText = `${trimmed}\n${refs.join("\n")}`;
          }
        } catch (err) {
          setError(err instanceof Error ? `附件上传失败：${err.message}` : "附件上传失败");
          return;
        }
        userMsg.backendText = backendText;
      }

      const history: AguiMessage[] = toAguiHistory([...messagesRef.current, userMsg]);
      // Pending "thinking" placeholder: from the moment of send the thread
      // shows the shimmer + dots (template demo behavior) until the backend's
      // first reasoning/text token arrives; applyAguiEvent folds the real
      // assistant message into it.
      const thinking: LiveMessage = {
        id: newId("assistant"),
        role: "assistant",
        text: "",
        tools: [],
        reasoningPhases: [],
        status: "streaming",
      };
      update([...messagesRef.current, userMsg, thinking]);
      setStatus("submitted");
      setError(null);
      void startRun(history, {options});
    },
    [status, threadId, update, startRun],
  );

  // A turn can include reasoning, several tool blocks and the final answer.
  // Replace that whole range, sending only the context through its question.
  const regenerate = useCallback(async (answerId?: string) => {
    if (status !== "ready" || replaying || runAbortRef.current) return;
    const all = messagesRef.current;
    let userIdx = answerId === undefined ? all.length - 1 :
      all.findIndex(m => m.role === "assistant" && m.id === answerId);
    while (userIdx >= 0 && all[userIdx].role !== "user") userIdx--;
    if (userIdx < 0 || (userIdx === all.length - 1 && !all[userIdx].stoppedBeforeAnswer)) return;
    const nextUser = all.findIndex((m, i) => i > userIdx && m.role === "user");
    const suffix = nextUser < 0 ? [] : all.slice(nextUser);
    const base = all.slice(0, userIdx + 1);
    const history = toAguiHistory(base);
    const thinking: LiveMessage = {
      id: newId("assistant"),
      role: "assistant",
      text: "",
      tools: [],
      reasoningPhases: [],
      status: "streaming",
    };
    update([...base, thinking, ...suffix]);
    setStatus("submitted");
    setError(null);
    await startRun(history, {previous: all, suffix});
  }, [status, replaying, update, startRun]);

  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  // ── Stop the active run ───────────────────────────────────────────────────
  const stop = useCallback(() => {
    const thread = threadRef.current;
    void agui.stop(thread).then((ok) => {
      if (!ok && threadRef.current === thread) setError("停止请求失败，请重试。");
    });
  }, []);

  // ── Approve / reject a pending tool call ─────────────────────────────────
  const decidingRef = useRef<Set<string>>(new Set());
  const decideApproval = useCallback(
    (toolCallId: string, approved: boolean) => {
      if (decidingRef.current.has(toolCallId)) return;
      decidingRef.current.add(toolCallId);
      // Optimistic: the card switches to a plain waiting state at once; the
      // backend's TOOL_CALL_RESULT (executed or rejected) lands right after.
      update(setToolState(messagesRef.current, toolCallId, "input-available"));
      agui
        .decideApproval(threadRef.current, toolCallId, approved)
        .catch((err: unknown) => {
          // Roll back so the user can retry the click.
          update(setToolState(messagesRef.current, toolCallId, "requires-action"));
          setError(err instanceof Error ? err.message : "授权请求失败，请重试。");
        })
        .finally(() => {
          decidingRef.current.delete(toolCallId);
        });
    },
    [update],
  );

  // ── Answer a pending multiple-choice question ───────────────────────────
  const answeringRef = useRef<Set<string>>(new Set());
  const decideQuestion = useCallback(
    (toolCallId: string, answer: {selected: string[]; custom?: string}) => {
      if (answeringRef.current.has(toolCallId)) return;
      answeringRef.current.add(toolCallId);
      // Optimistic: the card switches to a plain waiting state at once; the
      // backend's TOOL_CALL_RESULT (the user's choice) lands right after.
      update(setToolState(messagesRef.current, toolCallId, "input-available"));
      agui
        .decideQuestion(threadRef.current, toolCallId, answer)
        .catch((err: unknown) => {
          // Roll back so the user can retry the click.
          update(setToolState(messagesRef.current, toolCallId, "requires-question"));
          setError(err instanceof Error ? err.message : "回答提交失败，请重试。");
        })
        .finally(() => {
          answeringRef.current.delete(toolCallId);
        });
    },
    [update],
  );

  return {messages, status, error, usage, replaying, send, regenerate, stop, decideApproval, decideQuestion};
}
