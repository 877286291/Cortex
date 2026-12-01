"use client";

import {ChatConversation, ChatLoader} from "@heroui-pro/react";

import {ChatComposer} from "../components/chat-composer";
import {ThreadMessage} from "../components/thread-message";
import {useCortexChat} from "../hooks/use-cortex-chat";
import {toUiMessages} from "../lib/agui-chat";
import {chatStrings} from "../i18n/strings";

export interface ChatPageProps {
  threadId: string;
}

export function ChatPage({threadId}: ChatPageProps) {
  const {messages, status, error, replaying, send, stop, decideApproval, decideQuestion} =
    useCortexChat(threadId);
  const uiMessages = toUiMessages(messages);

  return (
    <div className="flex h-[calc(100svh-var(--chat-navbar-height,64px))] flex-col overflow-hidden">
      <ChatConversation className="min-h-0 flex-1">
        <ChatConversation.Content className="flex flex-col">
          <div className="mx-auto flex w-full max-w-[714px] flex-col gap-8 px-4 pb-6 pt-10">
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
                onQuestionAnswer={decideQuestion}
                onToolApproval={decideApproval}
              />
            ))}
          </div>
          <ChatConversation.ScrollAnchor />
        </ChatConversation.Content>
      </ChatConversation>

      <div className="bg-background shrink-0 px-4 pb-4 pt-3">
        <div className="mx-auto w-full max-w-[714px]">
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
