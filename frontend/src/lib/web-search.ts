const KEY = "cortex-web-search";
let temporary: boolean | undefined;

export function getWebSearch(): boolean {
  if (temporary !== undefined) return temporary;
  try {
    return globalThis.localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export function setWebSearch(enabled: boolean): void {
  try {
    globalThis.localStorage.setItem(KEY, enabled ? "1" : "0");
    temporary = undefined;
  } catch {
    temporary = enabled;
  }
}
