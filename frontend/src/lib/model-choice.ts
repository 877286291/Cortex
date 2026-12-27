/**
 * Composer model selection, persisted in localStorage so it survives reloads
 * and is shared by every composer instance (main chat + /new page). The chat
 * hook reads it at send time and passes it to the backend run payload
 * (`model`); the backend pins that model for the whole run and falls back to
 * the deployment default when the field is absent. An unknown id (stale value
 * after the registry changes) falls back to the first entry.
 */
import {CHAT_MODELS} from "../data/chat";

const KEY = "cortex-model-choice";

export function getModelChoice(): string {
  try {
    const v = globalThis.localStorage.getItem(KEY);
    if (v && CHAT_MODELS.some((m) => m.id === v)) return v;
  } catch {
    // private mode / storage full: fall through to the default
  }
  return CHAT_MODELS[0]?.id ?? "";
}

export function setModelChoice(id: string): void {
  try {
    globalThis.localStorage.setItem(KEY, id);
  } catch {
    // private mode / storage full: the selection still works for this render tree
  }
}
