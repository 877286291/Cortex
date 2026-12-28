"use client";

import {ChatConversation, ChatLoader} from "@heroui-pro/react";
import {useCallback, useMemo, useRef, useState} from "react";

import {ChatComposer} from "../components/chat-composer";
import {ActionCard} from "../components/action-card";
import {QuestionCard} from "../components/question-card";
import {TaskPanel} from "../components/task-panel";
import {ThreadMessage} from "../components/thread-message";
import type {ChatMessage} from "../data/chat";
import {useCortexChat} from "../hooks/use-cortex-chat";
import {latestTodosInfo, toUiMessages, type ToolCallState} from "../lib/agui-chat";
import {chatStrings} from "../i18n/strings";

export interface ChatPageProps {
  threadId: string;
}

// Mirrors ThreadMessage's early returns: does this row actually paint pixels?
// (Kept in sync with thread-message.tsx — a "hidden" row must not count as the
// previous visible sibling, or a tight row would be pulled up across a hole.)
function rendersVisible(message: ChatMessage): boolean {
  if (message.status === "streaming" && !message.live && !message.text?.trim() && !message.execution && !message.reasoning && !message.fileGroup && !message.sourceGroup) {
    return false;
  }
  if (
    message.role === "assistant" && message.status === "complete" && message.runStartedAt == null &&
    !message.text?.trim() && !message.markdown?.trim() &&
    !message.execution && !message.reasoning && !message.sourceGroup && !message.fileGroup
  ) {
    return false;
  }
  return true;
}

// One reply renders as several adjacent assistant rows (thinking card → merged
// "意图说明" card → answer). The list container's gap-8 is turn spacing, which
// would stack 48px between same-reply cards; the template keeps them 8px apart
// inside one Body. Mark rows whose previous VISIBLE sibling is also an
// assistant row so ThreadMessage can pull them up (tight). Turn spacing after
// a user bubble is untouched.
/**
 * One O(n) pass computing the id of every tight row (the previous VISIBLE
 * sibling is an assistant row). The list maps `uiMessages` on every render —
 * including every SSE token of a live reply — so the old per-row O(n) scan
 * was O(n²) per render on a long thread.
 */
function tightIds(msgs: readonly ChatMessage[]): Set<string> {
  const out = new Set<string>();
  let prevVisibleRole: "assistant" | "user" | null = null;
  for (const m of msgs) {
    if (!rendersVisible(m)) continue;
    if (m.role === "assistant" && prevVisibleRole === "assistant") out.add(m.id);
    prevVisibleRole = m.role;
  }
  return out;
}

export function ChatPage({threadId}: ChatPageProps) {
  const {messages, status, error, replaying, send, regenerate, stop, decideApproval, decideQuestion} =
    useCortexChat(threadId);
  // Both reducers scan every live message; run them only when the messages
  // array actually changed (not on unrelated re-renders of this page).
  const uiMessages = useMemo(() => toUiMessages(messages), [messages]);
  const tightSet = useMemo(() => tightIds(uiMessages), [uiMessages]);
  const stoppedBeforeAnswer = messages.at(-1)?.stoppedBeforeAnswer;
  // Regenerate lives only on the thread's LAST assistant reply — re-running
  // an earlier one would fork the conversation. The id is stable, so the
  // button keeps its identity across re-renders while that reply is newest.
  const lastAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return messages[i].id;
    }
    return null;
  }, [messages]);
  // The thread's current task list (newest run's TODO_UPDATE), docked above
  // the composer — no longer rendered inside the conversation.
  const taskInfo = useMemo(() => latestTodosInfo(messages), [messages]);
  // Tool calls currently blocked on a user decision: the exec approval card
  // (`requires-action`) and the askUserQuestion card (`requires-question`).
  // Both render above the composer so the decision sits at the user's input.
  const pendingActions = useMemo(() => {
    const out: ToolCallState[] = [];
    for (const m of messages) {
      for (const t of m.tools) {
        if (t.state === "requires-question" || t.state === "requires-action") out.push(t);
      }
    }
    return out;
  }, [messages]);

  // "编辑" on a user bubble: re-fill the composer with that message's text so
  // the user can tweak it and resend (lands as a fresh turn). `seq` is bumped
  // per click so the SAME text re-applies after the field was cleared.
  // Stable callback refs: ThreadMessage is memoized, and a fresh closure per
  // render would re-render the target row on EVERY streaming token.
  const [editPrefill, setEditPrefill] = useState<{seq: number; text: string} | null>(null);
  const editSeqRef = useRef(0);
  const handleEdit = useCallback((text: string) => {
    editSeqRef.current += 1;
    setEditPrefill({seq: editSeqRef.current, text});
  }, []);
  const handleRegenerate = useCallback(() => {
    void regenerate();
  }, [regenerate]);

  return (
    <div className="flex h-[calc(100svh-var(--chat-navbar-height,64px))] flex-col overflow-hidden">
      {/* initial/resize="instant": opening a history thread commits the whole
          conversation at once (buffered replay in useCortexChat) — the follow-
          to-bottom scroll must be an instant jump, not a smooth glide over
          the entire thread length (that glide is what made history restore
          look slow and janky). Live streaming tracking is unaffected: it only
          ever jumps by the height of the newest content. */}
      <ChatConversation className="min-h-0 flex-1" initial="instant" resize="instant">
        <ChatConversation.Content className="flex flex-col">
          <div className="mx-auto flex w-full max-w-[calc(25%_+_535.5px)] flex-col gap-8 px-4 pb-6 pt-10">
            {error ? (
              <div
                className="border-danger/40 bg-danger/10 text-danger mx-auto max-w-full rounded-xl border px-4 py-3 text-sm"
                role="alert"
              >
                {error}
              </div>
            ) : null}

            {replaying && !uiMessages.length ? (
              <div className="text-muted flex flex-col items-center gap-3 py-16">
                <ChatLoader.Dots />
                <span className="text-sm">{chatStrings.loading.pending}</span>
              </div>
            ) : null}

            {!replaying && !uiMessages.length ? (
              <div className="text-muted mx-auto max-w-md py-16 text-center text-sm">
                这是一段新的对话，直接在下方输入开始吧。
              </div>
            ) : null}

            {uiMessages.map((message) => (
              <ThreadMessage
                key={message.id}
                message={message}
                tight={tightSet.has(message.id)}
                onRegenerate={
                  !stoppedBeforeAnswer && message.id === lastAssistantId && status === "ready"
                    ? handleRegenerate
                    : undefined
                }
                onEdit={
                  message.role === "user" && status === "ready"
                    ? handleEdit
                    : undefined
                }
              />
            ))}
            {stoppedBeforeAnswer && !replaying && status === "ready" && (
              <div className="text-muted flex items-center gap-3 text-sm">
                已停止生成
                <button type="button" className="text-foreground cursor-pointer underline underline-offset-4" onClick={handleRegenerate}>
                  {chatStrings.actions.regenerate}
                </button>
              </div>
            )}
          </div>
          <ChatConversation.ScrollAnchor />
        </ChatConversation.Content>
      </ChatConversation>

      <div className="bg-background shrink-0 px-4 pb-4 pt-3">
        <div className="mx-auto w-full max-w-[calc(25%_+_535.5px)]">
          {pendingActions.length ? (
            <div className="mb-3 flex flex-col gap-3">
              {pendingActions.map((t) =>
                t.state === "requires-question" ? (
                  <QuestionCard
                    key={t.id}
                    onAnswer={decideQuestion}
                    tool={{
                      input: t.input,
                      state: "requires-question",
                      toolCallId: t.id,
                      toolName: t.name,
                    }}
                  />
                ) : (
                  <ActionCard
                    key={t.id}
                    onDecide={decideApproval}
                    tool={{
                      argsText: t.argsText,
                      input: t.input,
                      output: t.output,
                      state: "requires-action",
                      toolCallId: t.id,
                      toolName: t.name,
                    }}
                  />
                ),
              )}
            </div>
          ) : null}
          {taskInfo ? (
            <div className="mb-3">
              <TaskPanel key={taskInfo.key} info={taskInfo} />
            </div>
          ) : null}
          <ChatComposer
            disabled={replaying}
            prefill={editPrefill?.text ?? null}
            prefillSeq={editPrefill?.seq ?? 0}
            status={status}
            onSubmit={(text, files) => void send(text, files)}
            onStop={stop}
          />
        </div>
      </div>
    </div>
  );
}
