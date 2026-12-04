"use client";

import {Pencil} from "@gravity-ui/icons";

import {useCallback} from "react";

import {ChatMessageActions} from "@heroui-pro/react";

import {chatStrings} from "../i18n/strings";

interface MessageActionsProps {
  variant: "full" | "minimal";
  /** The message text the Copy button writes to the clipboard. */
  text: string;
  /** Regenerate the reply — omit to hide the button (offered only on the
   *  thread's last assistant turn). */
  onRegenerate?: () => void;
  /** Edit the user message (re-fills the composer) — user bubbles only.
   *  Receives the message text (callers pass a STABLE callback; a fresh
   *  closure capturing the text per render would defeat ThreadMessage's
   *  memo on every streaming token). */
  onEdit?: (text: string) => void;
}

export function MessageActions({variant, text, onRegenerate, onEdit}: MessageActionsProps) {
  // The preset buttons are presentation-only: the copy is done here (the
  // component only animates its own check mark on press).
  const handleCopy = useCallback(() => {
    void navigator.clipboard
      .writeText(text)
      .catch(() => undefined); // clipboard unavailable (insecure context) — ignore
  }, [text]);

  return (
    <ChatMessageActions>
      {onEdit ? (
        <ChatMessageActions.Action
          aria-label={chatStrings.actions.edit}
          onPress={() => onEdit(text)}
          tooltip={chatStrings.actions.edit}
        >
          <Pencil className="size-4" />
        </ChatMessageActions.Action>
      ) : null}
      <ChatMessageActions.Copy
        aria-label={chatStrings.actions.copy}
        onPress={handleCopy}
        tooltip={chatStrings.actions.copy}
      />
      {variant === "full" ? (
        <>
          <ChatMessageActions.ThumbsUp
            aria-label={chatStrings.actions.thumbsUp}
            tooltip={chatStrings.actions.thumbsUp}
          />
          <ChatMessageActions.ThumbsDown
            aria-label={chatStrings.actions.thumbsDown}
            tooltip={chatStrings.actions.thumbsDown}
          />
          {onRegenerate ? (
            <ChatMessageActions.Regenerate
              aria-label={chatStrings.actions.regenerate}
              onPress={onRegenerate}
              tooltip={chatStrings.actions.regenerate}
            />
          ) : null}
          <ChatMessageActions.Menu
            aria-label={chatStrings.actions.menu}
            tooltip={chatStrings.actions.menuTooltip}
          />
        </>
      ) : null}
    </ChatMessageActions>
  );
}
