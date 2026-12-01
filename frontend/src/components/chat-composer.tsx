"use client";

import type {ChatAttachmentListItem} from "./chat-attachment-list";
import type {ChatStatus} from "@heroui-pro/react";
import type {ChangeEvent} from "react";

import {Globe, Paperclip} from "@gravity-ui/icons";
import {ListBox, Select} from "@heroui/react";
import {PromptInput} from "@heroui-pro/react";
import {useCallback, useEffect, useRef, useState, type DragEvent} from "react";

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
  const [isFileDragging, setIsFileDragging] = useState(false);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPrefillText = useRef<string>("");
  // dragenter/dragleave fire per child element; a counter keeps the overlay
  // from flickering while the pointer moves inside the composer.
  const dragDepthRef = useRef(0);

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

  // ── Drag & drop attachments ──────────────────────────────────────────────
  // Only react to real file drags; text/URL drags must still fall through to
  // the textarea's native drop (inserts at the caret).
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event) || isGenerating || disabled) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsFileDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event) || isGenerating || disabled) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsFileDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsFileDragging(false);
    if (isGenerating || disabled) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length) handleFilesSelected(files);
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
    <div className="relative">
      <PromptInput
        className={className}
        status={status}
        value={value}
        size="lg"
        variant="primary"
        isDisabled={disabled}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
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
            <PromptInput.TextArea className="min-h-24" placeholder={placeholder} />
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
      {isFileDragging && (
        <div className="border-primary/60 bg-background/80 pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl border-2 border-dashed backdrop-blur-[1px]">
          <span className="text-primary text-sm font-medium">{chatStrings.composer.dropFiles}</span>
        </div>
      )}
    </div>
  );
}
