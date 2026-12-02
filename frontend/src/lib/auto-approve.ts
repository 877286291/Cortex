/**
 * Composer "自动授权" toggle, persisted in localStorage so it survives reloads
 * and is shared by every composer instance (main chat + /new page). The chat
 * hook reads it at send time and passes it to the backend run payload
 * (`autoApprove`), which skips the exec approval gate for that run.
 */

const KEY = "cortex-auto-approve";

export function getAutoApprove(): boolean {
  try {
    return globalThis.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setAutoApprove(value: boolean): void {
  try {
    globalThis.localStorage.setItem(KEY, value ? "1" : "0");
  } catch {
    // private mode / storage full: the toggle still works for this render tree
  }
}
