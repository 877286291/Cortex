/**
 * Composer thinking selection, persisted in localStorage so it survives reloads
 * and is shared by every composer instance (main chat + /new page). The chat
 * hook reads it at send time and turns it into the backend run payload
 * (`enableThinking` + `thinkingEffort`). An unknown id (stale value after the
 * registry changes) falls back to the default.
 *
 * A saved manual choice takes precedence over automatic selection.
 */
import {CHAT_THINKING_MODES, type ThinkingMode} from "../data/chat";

const KEY = "cortex-thinking-choice";
const DEFAULT_MODE: ThinkingMode = "auto";

let selection: ThinkingMode | undefined;

export function getThinkingMode(): ThinkingMode {
  if (selection !== undefined) return selection;
  try {
    const v = globalThis.localStorage.getItem(KEY);
    if (v && CHAT_THINKING_MODES.some((m) => m.id === v)) return v as ThinkingMode;
  } catch {
    // private mode / storage full: fall through to the default
  }
  return DEFAULT_MODE;
}

export function setThinkingMode(mode: ThinkingMode): void {
  selection = mode;
  try {
    globalThis.localStorage.setItem(KEY, mode);
  } catch {
    // private mode / storage full: the selection still works for this render tree
  }
}

/**
 * The persisted mode translated into the backend run payload fields: "off"
 * disables reasoning (no effort sent); any other id IS the wire effort value,
 * turning thinking on at that strength. Spread into the agui.run input.
 */
export function thinkingRunFields(): {enableThinking: boolean; thinkingEffort?: string} {
  const mode = getThinkingMode();
  return mode === "off"
    ? {enableThinking: false}
    : {enableThinking: true, thinkingEffort: mode};
}
