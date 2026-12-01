"use client";

import {useLayoutEffect, useRef, useState} from "react";

import type {ChatMessage, ChatMessageReasoning, ChatMessageSource, ChatMessageTool} from "../data/chat";

import {
  ApprovalCard,
  ChainOfThought,
  ChatLoader,
  ChatMessage as ChatMessagePrimitive,
  ChatSource,
  ChatSources,
  TextShimmer,
} from "@heroui-pro/react";
import type {ApprovalCardQuestion, ApprovalCardSubmitResult} from "@heroui-pro/react";
import {ChatTool, ChatToolGroup} from "@heroui-pro/react/chat-tool";
import {Markdown} from "@heroui-pro/react/markdown";

import {chatStrings} from "../i18n/strings";

import {ChatAttachmentList} from "./chat-attachment-list";
import {MessageActions} from "./message-actions";
import {TodoCard} from "./todo-card";

export interface ThreadMessageProps {
  message: ChatMessage;
  /** Called with (toolCallId, approved) when the user clicks Approve/Reject. */
  onToolApproval?: (toolCallId: string, approved: boolean) => void;
  /** Called with (toolCallId, answer) when the user answers a question card. */
  onQuestionAnswer?: (toolCallId: string, answer: {selected: string[]; custom?: string}) => void;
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

/** Human-readable "结果" line for a finished askUserQuestion tool call. */
function questionResultText(output?: unknown): string | undefined {
  if (typeof output !== "string" || !output.trim()) return undefined;
  let d: {answered?: boolean; custom?: string | null; selected?: string[]};
  try {
    d = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (typeof d.answered !== "boolean") return undefined;
  if (!d.answered) return chatStrings.question.noAnswer;
  const parts: string[] = [];
  if (Array.isArray(d.selected) && d.selected.length) parts.push(d.selected.join("、"));
  if (typeof d.custom === "string" && d.custom.trim()) parts.push(d.custom.trim());
  return parts.length ? `${chatStrings.question.answeredPrefix}${parts.join("，")}` : chatStrings.question.noOption;
}

function QuestionCard({
  tool,
  onAnswer,
}: {
  tool: ChatMessageTool;
  onAnswer?: (toolCallId: string, answer: {selected: string[]; custom?: string}) => void;
}) {
  const input = (tool.input ?? {}) as {allow_multiple?: boolean; options?: unknown; question?: string};
  const options = Array.isArray(input.options)
    ? input.options.map((o) => String(o)).filter(Boolean)
    : [];
  const question: ApprovalCardQuestion = {
    allowCustom: true,
    id: "q",
    options: options.map((label) => ({id: label, label})),
    selectionMode: input.allow_multiple ? "multiple" : "single",
    title: input.question?.trim() || chatStrings.question.fallback,
  };
  const answerId = tool.toolCallId ?? "";
  const submit = (result: ApprovalCardSubmitResult) => {
    const a = result.answers[question.id];
    onAnswer?.(answerId, {
      custom: a?.custom?.trim() ? a.custom.trim() : undefined,
      selected: a?.selected ?? [],
    });
  };
  return (
    <ApprovalCard
      className="w-full"
      onDismiss={() => onAnswer?.(answerId, {selected: []})}
      onSubmit={submit}
      questions={[question]}
    >
      <ApprovalCard.Header>
        <ApprovalCard.Title />
        <ApprovalCard.Dismiss aria-label={chatStrings.question.dismiss} />
      </ApprovalCard.Header>
      <ApprovalCard.Content>
        <ApprovalCard.Options>
          {(option) => <ApprovalCard.Option value={option.id} />}
        </ApprovalCard.Options>
        <ApprovalCard.CustomInput
          aria-label={chatStrings.question.customLabel}
          placeholder={chatStrings.question.customPlaceholder}
        />
      </ApprovalCard.Content>
      <ApprovalCard.Footer>
        <ApprovalCard.Actions>
          <ApprovalCard.Skip>{chatStrings.question.skip}</ApprovalCard.Skip>
          <ApprovalCard.Continue>{chatStrings.question.send}</ApprovalCard.Continue>
        </ApprovalCard.Actions>
      </ApprovalCard.Footer>
    </ApprovalCard>
  );
}

function renderTool(
  tool: ChatMessageTool,
  prefix: string,
  key: string,
  onToolApproval?: (toolCallId: string, approved: boolean) => void,
  onQuestionAnswer?: (toolCallId: string, answer: {selected: string[]; custom?: string}) => void,
) {
  if (tool.state === "requires-question") {
    return <QuestionCard key={key} onAnswer={onQuestionAnswer} tool={tool} />;
  }
  if (tool.state === "requires-action") {
    return (
      <ChatTool
        key={key}
        defaultExpanded
        approveLabel={chatStrings.tool.approve}
        argsText={tool.argsText}
        input={tool.input}
        output={tool.output}
        rejectLabel={chatStrings.tool.reject}
        state={tool.state}
        toolCallId={tool.toolCallId}
        toolName={tool.toolName}
        triggerPrefix={`${chatStrings.tool.approvalNeeded} `}
        onApprove={() => tool.toolCallId && onToolApproval?.(tool.toolCallId, true)}
        onReject={() => tool.toolCallId && onToolApproval?.(tool.toolCallId, false)}
      />
    );
  }

  // A finished question reads better as "已选择：A" than as raw JSON.
  const output = tool.toolName === "askUserQuestion"
    ? questionResultText(tool.output) ?? tool.output
    : tool.output;
  return (
    <ChatTool
      key={key}
      argsText={tool.argsText}
      defaultExpanded={tool.state === "input-streaming"}
      errorText={tool.errorText}
      input={tool.input}
      output={output}
      state={tool.state}
      toolName={tool.toolName}
      triggerPrefix={`${prefix} `}
    />
  );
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

export function ThreadMessage({message, onToolApproval, onQuestionAnswer}: ThreadMessageProps) {
  // A streaming block that has produced no visible content yet (a
  // whitespace-only preamble turn between tool calls) and is not the tail
  // "live" message would render as a zero-height ghost — skip it entirely so
  // it can't stack a duplicate dots row or an extra gap between real blocks.
  if (
    message.status === "streaming" && !message.live &&
    !message.text?.trim() && !message.tools?.length && !message.toolGroup &&
    !message.reasoning && !message.todos?.length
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

        {message.toolGroup ? (
          <ChatToolGroup active={message.toolGroup.active} defaultExpanded={false}>
            <ChatToolGroup.Trigger>{message.toolGroup.label}</ChatToolGroup.Trigger>
            <ChatToolGroup.Content>
              {message.toolGroup.tools.map((tool, index) =>
                renderTool(
                  tool,
                  chatStrings.tool.used,
                  `${tool.toolName}-${index}`,
                  onToolApproval,
                  onQuestionAnswer,
                ),
              )}
            </ChatToolGroup.Content>
          </ChatToolGroup>
        ) : null}

        {message.tools?.map((tool, index) =>
          renderTool(
            tool,
            chatStrings.tool.used,
            `${tool.toolName}-${index}`,
            onToolApproval,
            onQuestionAnswer,
          ),
        )}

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
