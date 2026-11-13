import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

/**
 * Cortex talks to any OpenAI-compatible model server (vLLM, Ollama, ...)
 * through `@ai-sdk/openai-compatible`, which yields an AI-SDK v5
 * (`LanguageModelV2`) model — the version Mastra's `stream()` (and therefore
 * the CopilotKit / AG-UI route) requires.
 *
 * Everything is driven by environment variables (set in `.env`):
 *   MODEL_BASE_URL  - server root, e.g. http://192.168.0.6:8000 (used + `/v1`)
 *   MODEL_NAME      - model id, e.g. qwen3.8-27b
 *   MODEL_API_KEY   - optional API key (default 'cortex')
 *   OLLAMA_* / PLANNER_MODEL are accepted as legacy aliases.
 */
const MODEL_BASE_URL =
  process.env.MODEL_BASE_URL ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434';
const MODEL_API_KEY = process.env.MODEL_API_KEY ?? 'cortex';

/** Default model — used by the coordinator / analyst. */
const DEFAULT_MODEL = process.env.MODEL_NAME ?? process.env.OLLAMA_MODEL ?? 'qwen3.8-27b';
/** Model used by the planner (same model here — only one is served). */
const PLANNER_MODEL = process.env.PLANNER_MODEL ?? DEFAULT_MODEL;

const provider = createOpenAICompatible({
  name: 'cortex-llm',
  baseURL: `${MODEL_BASE_URL.replace(/\/$/, '')}/v1`,
  apiKey: MODEL_API_KEY,
});

/** Return a v5 chat model handle for the given (or default) model id. */
export function model(id?: string) {
  return provider.chatModel(id ?? DEFAULT_MODEL);
}

/** Model used by the planning agent. */
export const plannerModel = () => model(PLANNER_MODEL);
/** Model used by the coordinator + analyst agents. */
export const mainModel = () => model(DEFAULT_MODEL);

export const LLM_INFO = { baseURL: MODEL_BASE_URL, defaultModel: DEFAULT_MODEL };
