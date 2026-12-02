"use client";

import {ChatConversation, ChatLoader} from "@heroui-pro/react";
import {useMemo} from "react";

import {ChatComposer} from "../components/chat-composer";
import {ActionCard} from "../components/action-card";
import {QuestionCard} from "../components/question-card";
import {TaskPanel} from "../components/task-panel";
import {ThreadMessage} from "../components/thread-message";
import {useCortexChat} from "../hooks/use-cortex-chat";
import {latestTodosInfo, toUiMessages, type ToolCallState} from "../lib/agui-chat";
import {chatStrings} from "../i18n/strings";

export interface ChatPageProps {
  threadId: string;
}

export function ChatPage({threadId}: ChatPageProps) {
  const {messages, status, error, replaying, send, stop, decideApproval, decideQuestion} =
    useCortexChat(threadId);
  const uiMessages = toUiMessages(messages);
  // The thread's current task list (newest run's TODO_UPDATE), docked above
  // the composer — no longer rendered inside the conversation.
  const taskInfo = latestTodosInfo(messages);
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

  return (
    <div className="flex h-[calc(100svh-var(--chat-navbar-height,64px))] flex-col overflow-hidden">
      <ChatConversation className="min-h-0 flex-1">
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
              <ThreadMessage key={message.id} message={message} />
            ))}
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
              <TaskPanel info={taskInfo} />
            </div>
          ) : null}
          <ChatComposer
            disabled={replaying}
            status={status}
            onSubmit={(text, files) => void send(text, files)}
            onStop={stop}
          />
        </div>
      </div>
    </div>
  );
}
