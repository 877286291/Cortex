"use client";

import {useLayoutEffect, useRef, useState} from "react";

import type {ChatMessage, ChatMessageReasoning, ChatMessageSource} from "../data/chat";

import {
  ChainOfThought,
  ChatLoader,
  ChatMessage as ChatMessagePrimitive,
  ChatSource,
  ChatSources,
  TextShimmer,
} from "@heroui-pro/react";
import {Markdown} from "@heroui-pro/react/markdown";

import {chatStrings} from "../i18n/strings";

import {ChatAttachmentList} from "./chat-attachment-list";
import {MessageActions} from "./message-actions";
import {TodoCard} from "./todo-card";

export interface ThreadMessageProps {
  message: ChatMessage;
}

function renderSource(source: ChatMessageSource, key: string) {
  if (source.sourceType === "url") {
    return (
      <ChatSource
        key={key}
        description={source.description}
        href={source.url}
        sourceType="url"
        title={source.title}
      />
    );
  }

  return <ChatSource key={key} sourceType="document" title={source.title} />;
}

/**
 * ChainOfThought body. Raw model reasoning is verbose, so the expanded view
 * is clamped to a short scrollable box (auto-following the tail while
 * streaming) with a "展开全文 / 收起" toggle instead of dumping the whole trace
 * and pushing the rest of the page away.
 */
function ReasoningContent({reasoning, streaming}: {reasoning: ChatMessageReasoning; streaming: boolean}) {
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    if (streaming && !expanded) {
      // Follow the live reasoning only while the user is at the tail.
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      if (nearBottom) el.scrollTop = el.scrollHeight;
    }
    if (!expanded) {
      setClamped(el.scrollHeight > el.clientHeight + 1);
    }
  }, [reasoning.steps, streaming, expanded]);

  return (
    <div className="w-full">
      {expanded ? (
        <button
          type="button"
          className="text-foreground/70 hover:text-foreground mt-1 text-xs font-medium transition-colors"
          onClick={() => setExpanded(false)}
        >
          {chatStrings.reasoning.collapse}
        </button>
      ) : null}

      <div
        ref={boxRef}
        className={expanded ? undefined : "max-h-60 overflow-y-auto overscroll-contain"}
      >
        <ChainOfThought.Steps>
          {reasoning.steps.map((step) => (
            <ChainOfThought.Step key={step.label} label={step.label}>
              {step.content}
            </ChainOfThought.Step>
          ))}
        </ChainOfThought.Steps>
      </div>

      {clamped && !expanded ? (
        <button
          type="button"
          className="text-foreground/70 hover:text-foreground mt-1 text-xs font-medium transition-colors"
          onClick={() => setExpanded(true)}
        >
          {chatStrings.reasoning.expandAll}
        </button>
      ) : null}
    </div>
  );
}

export function ThreadMessage({message}: ThreadMessageProps) {
  // A streaming block that has produced no visible content yet (a
  // whitespace-only preamble turn between tool calls) and is not the tail
  // "live" message would render as a zero-height ghost — skip it entirely so
  // it can't stack a duplicate dots row or an extra gap between real blocks.
  if (
    message.status === "streaming" && !message.live &&
    !message.text?.trim() && !message.reasoning && !message.todos?.length
  ) {
    return null;
  }
  // A finalized assistant block whose only content was tool calls (hidden from
  // the UI) would otherwise paint an empty avatar row — drop it.
  if (
    message.role === "assistant" && message.status === "complete" &&
    !message.text?.trim() && !message.markdown?.trim() &&
    !message.reasoning && !message.todos?.length &&
    !message.listItems?.length && !message.image &&
    !message.sourceGroup && !message.sources?.length
  ) {
    return null;
  }
  if (message.role === "user") {
    return (
      <ChatMessagePrimitive.User>
        {message.attachments?.length ? (
          <ChatAttachmentList attachments={message.attachments} className="mb-2" />
        ) : null}
        <ChatMessagePrimitive.Bubble>
          <ChatMessagePrimitive.Content>{message.text}</ChatMessagePrimitive.Content>
        </ChatMessagePrimitive.Bubble>
      </ChatMessagePrimitive.User>
    );
  }

  return (
    <ChatMessagePrimitive.Assistant>
      <ChatMessagePrimitive.Avatar
        alt={message.avatar?.alt ?? chatStrings.assistant.avatarAlt}
        fallback={message.avatar?.fallback ?? chatStrings.assistant.avatarFallback}
        show={message.showAvatar ?? false}
        src={message.avatar?.src}
      />

      <ChatMessagePrimitive.Body>
        {message.reasoning ? (
          // Key remount on the expand-state flip: expanded while thinking,
          // auto-collapsed once the answer completes (demo behavior).
          <ChainOfThought
            defaultExpanded={message.reasoning.defaultExpanded ?? false}
            isStreaming={message.status === "streaming"}
            key={message.reasoning.defaultExpanded ? "thinking" : "thought"}
          >
            <ChainOfThought.Trigger>{message.reasoning.trigger}</ChainOfThought.Trigger>
            <ChainOfThought.Content>
              <ReasoningContent
                reasoning={message.reasoning}
                streaming={message.status === "streaming"}
              />
            </ChainOfThought.Content>
          </ChainOfThought>
        ) : null}

        {message.todos?.length ? <TodoCard todos={message.todos} /> : null}

        {message.status === "streaming" ? (
          <>
            {/* Whitespace-only turns (model preambles before tool calls)
                would render as invisible blank lines — skip them. */}
            {message.text?.trim() ? <TextShimmer>{message.text}</TextShimmer> : null}
            {/* One "working" indicator per reply: only the tail streaming
                message shows the dots (see toUiMessages `live`). */}
            {message.live ? <ChatLoader.Dots /> : null}
          </>
        ) : null}

        {message.status === "skeleton" ? (
          <ChatLoader.Skeleton label={message.loaderLabel ?? chatStrings.loading.pending} />
        ) : null}

        {message.status !== "streaming" && message.status !== "skeleton" ? (
          <>
            {message.markdown ? (
              <ChatMessagePrimitive.Content>
                <Markdown>{message.markdown}</Markdown>
              </ChatMessagePrimitive.Content>
            ) : message.text ? (
              <ChatMessagePrimitive.Content>
                <Markdown>{message.text}</Markdown>
              </ChatMessagePrimitive.Content>
            ) : null}

            {message.listItems?.length ? (
              <ChatMessagePrimitive.Content>
                <ol className="list-decimal space-y-1 pl-6">
                  {message.listItems.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ol>
              </ChatMessagePrimitive.Content>
            ) : null}

            {message.image ? (
              <ChatMessagePrimitive.Media>
                <img
                  alt={message.image.alt}
                  className="size-[341px] rounded-2xl object-cover"
                  src={message.image.src}
                />
              </ChatMessagePrimitive.Media>
            ) : null}

            {message.sourceGroup ? (
              <ChatSources defaultExpanded={false}>
                <ChatSources.Trigger>{message.sourceGroup.label}</ChatSources.Trigger>
                <ChatSources.Content>
                  <ChatSources.List>
                    {message.sourceGroup.sources.map((source, index) =>
                      renderSource(
                        source,
                        source.sourceType === "url"
                          ? `${source.url}-${index}`
                          : `${source.title}-${index}`,
                      ),
                    )}
                  </ChatSources.List>
                </ChatSources.Content>
              </ChatSources>
            ) : null}

            {message.sources?.map((source, index) =>
              renderSource(source, `${source.title}-${index}`),
            )}

            {message.actions ? <MessageActions variant={message.actions} /> : null}
          </>
        ) : null}
      </ChatMessagePrimitive.Body>
    </ChatMessagePrimitive.Assistant>
  );
}
