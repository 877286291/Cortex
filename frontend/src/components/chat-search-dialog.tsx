"use client";

import type {ChatThread} from "../data/chat";

import {Comment, Magnifier} from "@gravity-ui/icons";
import {Kbd} from "@heroui/react";
import {Command} from "@heroui-pro/react";

export interface ChatSearchDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  threads: readonly ChatThread[];
  onSelect: (thread: ChatThread) => void;
}

export function ChatSearchDialog({isOpen, onOpenChange, onSelect, threads}: ChatSearchDialogProps) {
  return (
    <Command>
      <Command.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
        <Command.Container>
          <Command.Dialog aria-label="搜索会话">
            <Command.InputGroup aria-label="搜索你的会话">
              <Command.InputGroup.Prefix>
                <Magnifier />
              </Command.InputGroup.Prefix>
              <Command.InputGroup.Input
                placeholder="搜索你的会话"
                onKeyDownCapture={(event) => {
                  // With just one result the menu can leave virtual focus on
                  // the input. Respect IME confirmation and arrow selection.
                  if (
                    event.key !== "Enter" || event.nativeEvent.isComposing ||
                    event.currentTarget.hasAttribute("aria-activedescendant")
                  ) return;
                  const query = event.currentTarget.value.trim().toLocaleLowerCase();
                  if (!query) return;
                  const matches = threads.filter((thread) =>
                    `${thread.title} ${thread.preview}`.toLocaleLowerCase().includes(query),
                  );
                  if (matches.length !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  onSelect(matches[0]);
                }}
              />
              <Command.InputGroup.ClearButton />
              <Command.InputGroup.Suffix>
                <Kbd className="text-xs">
                  <Kbd.Content>Esc</Kbd.Content>
                </Kbd>
              </Command.InputGroup.Suffix>
            </Command.InputGroup>
            <Command.List
              renderEmptyState={() => (
                <div className="text-muted flex h-16 items-center justify-center text-sm">
                  没有匹配的会话。
                </div>
              )}
            >
              <Command.Group heading="最近会话">
                {threads.map((thread) => (
                  <Command.Item
                    key={thread.id}
                    textValue={`${thread.title} ${thread.preview}`}
                    onAction={() => onSelect(thread)}
                  >
                    <Comment />
                    <div className="flex min-w-0 flex-col">
                      <span className="text-foreground truncate text-sm font-medium">
                        {thread.title}
                      </span>
                      <span className="text-muted truncate text-xs">{thread.preview}</span>
                    </div>
                    <span className="text-muted ml-auto shrink-0 text-[11px]">
                      {thread.updatedAt}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            </Command.List>
            <Command.Footer className="justify-between [&_kbd]:h-5 [&_kbd]:text-xs">
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-0.5">
                    <Kbd className="text-xs">
                      <Kbd.Abbr keyValue="up" />
                    </Kbd>
                    <Kbd className="text-xs">
                      <Kbd.Abbr keyValue="down" />
                    </Kbd>
                  </div>
                  <span>选择</span>
                </div>
                <div className="flex items-center gap-2">
                  <Kbd>
                    <Kbd.Abbr keyValue="enter" />
                  </Kbd>
                  <span>打开会话</span>
                </div>
              </div>
            </Command.Footer>
          </Command.Dialog>
        </Command.Container>
      </Command.Backdrop>
    </Command>
  );
}
