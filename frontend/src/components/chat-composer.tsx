"use client";

import type {ChatAttachmentListItem} from "./chat-attachment-list";
import type {ChatStatus} from "@heroui-pro/react";
import type {ChangeEvent} from "react";

import {Globe, Paperclip} from "@gravity-ui/icons";
import {ListBox, Select} from "@heroui/react";
import {PromptInput} from "@heroui-pro/react";
import {useCallback, useEffect, useRef, useState} from "react";

import {CHAT_MODELS} from "../data/chat";
import {chatStrings} from "../i18n/strings";

import {ChatAttachmentList} from "./chat-attachment-list";

type PendingAttachment = {
  id: string;
  file: File;
  mimeType?: string;
  name: string;
  src?: string;
};

function createAttachmentId(file: File): string {
  return `${file.name}-${file.lastModified}-${
    globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  }`;
}

function revokeAttachmentUrl(attachment: PendingAttachment) {
  if (attachment.src?.startsWith("blob:")) URL.revokeObjectURL(attachment.src);
}

function revokeAttachmentUrls(items: readonly PendingAttachment[]) {
  items.forEach(revokeAttachmentUrl);
}

export interface ChatComposerProps {
  className?: string;
  modelId?: string;
  placeholder?: string;
  /** Composer lifecycle, driven by the chat run. */
  status: ChatStatus;
  /** Prefill the textarea (suggestion / ?prompt= link); re-applies when the text changes. */
  prefill?: string | null;
  disabled?: boolean;
  onSubmit: (text: string, files: File[]) => void;
  onStop: () => void;
}

export function ChatComposer({
  className,
  modelId = CHAT_MODELS[0]?.id ?? "cortex",
  placeholder = "你想了解什么？",
  prefill = null,
  disabled = false,
  status,
  onSubmit,
  onStop,
}: ChatComposerProps) {
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [value, setValue] = useState("");
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPrefillText = useRef<string>("");

  const clearTimers = useCallback(() => {
    // kept for API symmetry with the old mock; nothing to clear now
  }, []);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Suggestion / shared-link prefill (re-applies when the text changes).
  useEffect(() => {
    if (prefill == null || prefill === lastPrefillText.current) return;
    lastPrefillText.current = prefill;
    setValue(prefill);
  }, [prefill]);

  useEffect(() => {
    return () => {
      clearTimers();
      revokeAttachmentUrls(attachmentsRef.current);
    };
  }, [clearTimers]);

  const isGenerating = status === "submitted" || status === "streaming";
  const canSend = (Boolean(value.trim() || attachments.length) && status === "ready") || isGenerating;
  const sendLabel = isGenerating ? chatStrings.composer.stop : chatStrings.composer.send;

  const handleSubmit = () => {
    if (status !== "ready") return;
    if (!value.trim() && !attachments.length) return;

    const files = attachments.map((a) => a.file);
    onSubmit(value, files);
    revokeAttachmentUrls(attachments);
    setValue("");
    setAttachments([]);
  };

  const handleFilesSelected = (files: File[]) => {
    setAttachments((current) => [
      ...current,
      ...files.map((file) => ({
        id: createAttachmentId(file),
        file,
        mimeType: file.type,
        name: file.name,
        src: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
      })),
    ]);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);

    if (files.length) handleFilesSelected(files);

    event.currentTarget.value = "";
  };

  const handleRemoveAttachment = (attachment: ChatAttachmentListItem) => {
    if (!attachment.id) return;

    setAttachments((current) => {
      const removed = current.find((item) => item.id === attachment.id);

      if (removed) revokeAttachmentUrl(removed);

      return current.filter((item) => item.id !== attachment.id);
    });
  };

  return (
    <PromptInput
      className={className}
      status={status}
      value={value}
      variant="primary"
      isDisabled={disabled}
      onStop={onStop}
      onSubmit={handleSubmit}
      onValueChange={setValue}
    >
      <PromptInput.Shell>
        <PromptInput.Content>
          {attachments.length ? (
            <PromptInput.Attachments>
              <ChatAttachmentList
                attachments={attachments}
                removeLabel={chatStrings.composer.removeAttachment}
                onRemove={handleRemoveAttachment}
              />
            </PromptInput.Attachments>
          ) : null}
          <PromptInput.TextArea placeholder={placeholder} />
        </PromptInput.Content>
        <PromptInput.Toolbar>
          <PromptInput.ToolbarStart>
            <input
              ref={fileInputRef}
              aria-hidden
              multiple
              className="sr-only"
              disabled={isGenerating || disabled}
              tabIndex={-1}
              type="file"
              onChange={handleFileInputChange}
            />
            <PromptInput.Action
              aria-label={chatStrings.composer.attach}
              isDisabled={isGenerating || disabled}
              tooltip={chatStrings.composer.attach}
              onPress={() => fileInputRef.current?.click()}
            >
              <Paperclip className="size-4" />
            </PromptInput.Action>
            <Select
              aria-label={chatStrings.composer.model}
              defaultValue={modelId}
              isDisabled={isGenerating || disabled}
              placeholder="选择模型"
              variant="secondary"
            >
              <Select.Trigger className="flex items-center gap-2">
                <Globe className="size-4 shrink-0" />
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  {CHAT_MODELS.map((model) => (
                    <ListBox.Item key={model.id} id={model.id} textValue={model.label}>
                      {model.label}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </PromptInput.ToolbarStart>
          <PromptInput.ToolbarEnd>
            <PromptInput.Send aria-label={sendLabel} isDisabled={!canSend} />
          </PromptInput.ToolbarEnd>
        </PromptInput.Toolbar>
      </PromptInput.Shell>
      <PromptInput.Footer>{chatStrings.disclaimer}</PromptInput.Footer>
    </PromptInput>
  );
}
