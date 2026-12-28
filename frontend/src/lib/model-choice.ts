const KEY = "cortex-model-choice";
let models: readonly string[] = [];
let selected: string | undefined;

// Until the registry is available, omit the model so the backend picks its default.
export async function loadModels(signal: AbortSignal): Promise<readonly string[]> {
  try {
    const response = await fetch("/agent/models", {signal, cache: "no-store"});
    if (!response.ok) throw new Error("Model list unavailable");
    const {models: choices} = await response.json();
    if (!Array.isArray(choices) || !choices.every((id) => typeof id === "string" && id)) {
      throw new Error("Invalid model list");
    }
    if (!signal.aborted) models = choices;
  } catch {
    if (!signal.aborted) models = [];
  }
  return models;
}

export function getModelChoice(): string | undefined {
  let id = selected;
  try {
    id ??= globalThis.localStorage.getItem(KEY) ?? undefined;
  } catch {
    // Storage may be unavailable in private browsing.
  }
  return id && models.includes(id) ? id : models[0];
}

export function setModelChoice(id: string): void {
  if (!models.includes(id)) return;
  selected = id;
  try {
    globalThis.localStorage.setItem(KEY, id);
  } catch {
    // The in-memory selection is still available to the chat hook.
  }
}
