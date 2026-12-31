const KEY = "cortex-model-choice";
let models: readonly string[] = [];
export const efforts = {provider: "默认", auto: "自动", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "超高", off: "关闭"};
export type Effort = keyof typeof efforts;
export type ModelOptions = {contextWindow: number | null; thinking: Effort; thinkingModes?: Effort[]; images: boolean; tools: boolean};
export const defaults: ModelOptions = {contextWindow: null, thinking: "provider", images: false, tools: true};
export type ModelProfile = {options?: Partial<ModelOptions>; id: string; name: string; model: string; endpoint: string; hasKey: boolean};
let profiles: ModelProfile[] = [];
export function allowedEfforts(options?: Partial<ModelOptions>): Effort[] {
  const active = options?.thinking ?? defaults.thinking;
  return options?.thinkingModes?.length ? options.thinkingModes : [active];
}

export function profileFor(id: string) {
  return profiles.find(item => item.id === id);
}
export async function saveEffort(id: string, mode: Effort) {
  const response = await fetch("/agent/models/" + encodeURIComponent(id) + "/thinking?effort=" + encodeURIComponent(mode), {method: "PATCH"});
  if (!response.ok) throw new Error("思考力度保存失败");
  profiles = profiles.map(item => item.id === id ? {...item, options: {...item.options, thinking: mode}} : item);
}

export function modelName(id: string) {
  return profileFor(id)?.name ?? id;
}

let selected: string | undefined;

// Until the registry is available, omit the model so the backend picks its default.
export async function loadModels(signal: AbortSignal): Promise<readonly string[]> {
  try {
    const response = await fetch("/agent/models", {signal, cache: "no-store"});
    if (!response.ok) throw new Error("Model list unavailable");
    const {models: choices, profiles: custom = []} = await response.json();
    if (!Array.isArray(choices) || !choices.every((id) => typeof id === "string" && id)) {
      throw new Error("Invalid model list");
    }
    if (!signal.aborted) {
      models = choices;
      profiles = custom;
    }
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
