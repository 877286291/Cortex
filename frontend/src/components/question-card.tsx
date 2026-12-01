"use client";

import {ApprovalCard} from "@heroui-pro/react";
import type {ApprovalCardQuestion, ApprovalCardSubmitResult} from "@heroui-pro/react";

import type {ChatMessageTool} from "../data/chat";
import {chatStrings} from "../i18n/strings";

/**
 * The askUserQuestion card: a multiple-choice question the agent is blocked on
 * until the user picks an option (or types one). Rendered above the composer
 * (see ChatPage) so it sits right at the user's input, not buried in the
 * message stream.
 */
export function QuestionCard({
  tool,
  onAnswer,
  className = "w-full",
}: {
  tool: ChatMessageTool;
  onAnswer?: (toolCallId: string, answer: {selected: string[]; custom?: string}) => void;
  className?: string;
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
      className={className}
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
