"use client";

import {ChatTool} from "@heroui-pro/react/chat-tool";

import type {ChatMessageTool} from "../data/chat";
import {chatStrings} from "../i18n/strings";

/**
 * The exec approval card: a command the agent wants to run, blocked until the
 * user approves or rejects. Rendered above the composer (see ChatPage) so the
 * decision sits right at the user's input, not buried in the message stream.
 */
export function ActionCard({
  tool,
  onDecide,
  className = "w-full",
}: {
  tool: ChatMessageTool;
  onDecide?: (toolCallId: string, approved: boolean) => void;
  className?: string;
}) {
  return (
    <div className={className}>
      <ChatTool
        defaultExpanded
        approveLabel={chatStrings.tool.approve}
        argsText={tool.argsText}
        input={tool.input}
        output={tool.output}
        rejectLabel={chatStrings.tool.reject}
        state="requires-action"
        toolCallId={tool.toolCallId}
        toolName={tool.toolName}
        triggerPrefix={`${chatStrings.tool.approvalNeeded} `}
        onApprove={() => tool.toolCallId && onDecide?.(tool.toolCallId, true)}
        onReject={() => tool.toolCallId && onDecide?.(tool.toolCallId, false)}
      />
    </div>
  );
}
