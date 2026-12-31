"use client";

/**
 * In-SPA handoff for the "new chat" page: the composer there can't stream a
 * run into a thread that has no URL yet, so the first turn (text + files) is
 * stashed here and consumed by the target thread page right after navigation.
 */

export type PendingChat = {
  options?: import("./tasks").TaskOptions;
  text: string;
  files: File[];
};

const pending = new Map<string, PendingChat>();

export function clearPendingChats(): void {
  pending.clear();
}

export function setPendingChat(threadId: string, chat: PendingChat): void {
  pending.set(threadId, chat);
}

export function takePendingChat(threadId: string): PendingChat | undefined {
  const chat = pending.get(threadId);
  pending.delete(threadId);
  return chat;
}
