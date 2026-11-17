/**
 * Context compression — keeps long conversations inside the model window.
 *
 * The CopilotKit/AG-UI frontend sends the *full* message history on every
 * run, and the agents have no memory, so the whole history reaches the model
 * verbatim. `ContextCompressingAgent` wraps a normal Mastra agent: when the
 * inbound history exceeds the compaction threshold it summarizes the older
 * part with a dedicated summarizer and keeps only the most recent messages
 * verbatim. The summary is cached per conversation thread and updated
 * incrementally, so steady-state turns cost one small delta summary, not a
 * full re-summary.
 *
 * Safety: any failure in estimation/summarization degrades to the original
 * message list (the model just sees the full history, as before).
 *
 * Tunables (env):
 *   CORTEX_COMPACT_AT          token threshold before compaction
 *                              (default: 80% of the model's max input tokens,
 *                              detected from the OpenAI-compatible /v1/models)
 *   CORTEX_KEEP_MESSAGES       recent messages kept verbatim (default 20)
 *   CORTEX_MAX_SUMMARY_INPUT   token cap for one summarization call (default 150000)
 */
import { Agent } from '@mastra/core/agent';
import { mainModel, LLM_INFO } from '../llm';
import { recordConversation } from '../workspace/conversation-store';
import { CORTEX_USER_ID_KEY } from '../workspace/workspace';

/** Rough token estimate: CJK chars ~1 token each, other text ~4 chars/token. */
function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af);
    if (isCjk) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/** Flatten a Mastra/AG-UI message (string or parts) into plain text. */
function messageToText(msg: any): { role: string; text: string } {
  const role = typeof msg?.role === 'string' ? msg.role : 'user';
  let text = '';
  const c = msg?.content;
  if (typeof c === 'string') {
    text = c;
  } else if (Array.isArray(c)) {
    text = c
      .map((p: any) => {
        if (typeof p === 'string') return p;
        if (p?.type === 'text' && typeof p.text === 'string') return p.text;
        if (p?.type === 'tool-call' || p?.type === 'toolCall') {
          return `[tool call: ${p.toolName ?? p.name} ${typeof p.args === 'string' ? p.args : JSON.stringify(p.args ?? p.input ?? '')}]`;
        }
        if (p?.type === 'tool-result' || p?.type === 'toolResult') {
          const out = typeof p.result === 'string' ? p.result : JSON.stringify(p.result ?? '');
          return `[tool result ${p.toolName ?? p.toolCallName ?? ''}]: ${out}`;
        }
        return '';
      })
      .join('\n');
  }
  if (role === 'tool' && msg?.toolCallName) {
    text = `[tool result ${msg.toolCallName}]: ${text}`;
  }
  return { role, text };
}

function estimateMessagesTokens(messages: any[]): number {
  return messages.reduce((sum, m) => sum + estimateTextTokens(messageToText(m).text), 0);
}

/** Detect the model's input window from the OpenAI-compatible server. */
let detectedWindow: number | null = null;
export async function detectContextWindow(): Promise<number> {
  if (detectedWindow) return detectedWindow;
  try {
    const base = LLM_INFO.baseURL.replace(/\/$/, '');
    const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const data = (await res.json()) as { data?: { id: string; max_input_tokens?: number }[] };
      const entry = data.data?.find((m) => m.id === LLM_INFO.defaultModel) ?? data.data?.[0];
      if (entry?.max_input_tokens) {
        detectedWindow = entry.max_input_tokens;
        return detectedWindow;
      }
    }
  } catch {
    /* fall through to default */
  }
  detectedWindow = 262_144; // qwen3.8-27b default deployment
  return detectedWindow;
}

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

/** Token threshold at which compaction kicks in. */
export async function compactionThreshold(): Promise<number> {
  const override = Number(process.env.CORTEX_COMPACT_AT);
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  const window = await detectContextWindow();
  return Math.floor(window * 0.8);
}

const KEEP_MESSAGES = () => intEnv('CORTEX_KEEP_MESSAGES', 20);
const MAX_SUMMARY_INPUT = () => intEnv('CORTEX_MAX_SUMMARY_INPUT', 150_000);

/** Summarizer — same model, no tools, pure compression. */
const summarizer = new Agent({
  id: 'context-summarizer',
  name: 'Cortex Context Summarizer',
  instructions: `你是对话历史压缩器。把给定的对话压缩成一段简洁的摘要，必须保留：
- 用户的目标与关键决定
- 调用过的工具/命令及其关键结果（文件、数字、结论）
- 尚未解决的问题或待办
- 用户的语言偏好（摘要用对话的语言书写）
只输出摘要文本本身，不要任何前缀、标题或解释。`,
  model: mainModel(),
});

interface SummaryCache {
  summary: string;
  /** how many leading messages are already covered by the summary */
  count: number;
}

const summaryCache = new Map<string, SummaryCache>();

/**
 * Compress `messages` if it exceeds the threshold: older part → summary,
 * recent `KEEP_MESSAGES` kept verbatim. Returns the original list when
 * compression is not needed or fails.
 */
export async function compactMessages(messages: any[], threadId?: string): Promise<any[]> {
  if (!Array.isArray(messages) || messages.length <= KEEP_MESSAGES() + 2) return messages;

  const threshold = await compactionThreshold();
  const total = estimateMessagesTokens(messages);
  if (total <= threshold) return messages;

  const keep = KEEP_MESSAGES();
  let oldCount = messages.length - keep;

  // Never split a tool-result away from its assistant tool-call message.
  while (oldCount > 0 && messages[oldCount]?.role === 'tool') oldCount -= 1;
  if (oldCount < 2) return messages; // almost nothing to summarize

  const oldPart = messages.slice(0, oldCount);
  const recent = messages.slice(oldCount);

  const plain = oldPart
    .map((m) => messageToText(m))
    .filter((m) => m.text.trim().length > 0)
    .map((m) => ({
      role: m.role === 'assistant' || m.role === 'tool' ? 'assistant' : 'user',
      content: m.text,
    }));
  if (plain.length === 0) return messages;

  const cacheKey = threadId ?? '__no_thread__';
  const cached = summaryCache.get(cacheKey);

  let summary: string;
  try {
    if (cached && cached.count >= oldCount) {
      summary = cached.summary;
    } else if (cached) {
      const delta = plain.slice(cached.count);
      summary = await runSummarizer([
        { role: 'user', content: `以下是已有的历史摘要，请把它与后续新增对话合并，输出更新后的完整摘要：\n\n${cached.summary}` },
        ...delta,
      ]);
    } else {
      summary = await runSummarizer(plain);
    }
    summaryCache.set(cacheKey, { summary, count: oldCount });
  } catch (e) {
    console.warn('[context-compression] summarization failed, passing full history through:', e);
    return messages;
  }

  if (!summary.trim()) return messages;

  console.log(
    `[context-compression] compacted ${oldCount} messages (≈${total} tokens) → summary + ${recent.length} recent`,
  );
  return [
    {
      role: 'system',
      content: `【早前对话摘要】以下是本次对话之前内容的摘要，后续消息是最近的原文：\n\n${summary}`,
    },
    ...recent,
  ];
}

async function runSummarizer(messages: { role: string; content: string }[]): Promise<string> {
  const cap = MAX_SUMMARY_INPUT();
  let tokens = messages.reduce((s, m) => s + estimateTextTokens(m.content), 0);
  while (tokens > cap && messages.length > 2) {
    const dropped = messages.shift()!;
    tokens -= estimateTextTokens(dropped.content);
  }
  const { text } = await summarizer.generate(messages as any);
  return text?.trim() ?? '';
}

/**
 * Drop-in Agent subclass with inbound-history compaction. Register an
 * instance of this class with Mastra exactly like a regular Agent.
 */

/** Find the most recent user message text in an incoming message list. */
function lastUserText(messages: any): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const { text } = messageToText(m);
    if (text.trim()) return text;
  }
  return '';
}

export class ContextCompressingAgent extends Agent {
  constructor(config: any) {
    // The base Agent constructor performs the real config validation.
    super(config);
  }

  private threadFrom(options?: any): string | undefined {
    const t = options?.memory?.thread;
    return typeof t === 'string' && t ? t : undefined;
  }

  private actorIdFrom(options?: any): string | undefined {
    const v = options?.requestContext?.get?.(CORTEX_USER_ID_KEY);
    return typeof v === 'string' && v ? v : undefined;
  }

  /**
   * Fire-and-forget: persist this turn (user question + assistant answer) into
   * the per-user conversation history, so `conversation_search` can recall it
   * later. Recording must never delay or fail the agent's reply, so we build the
   * promise first, detach it, and only log on failure.
   */
  private record(
    userId: string | undefined,
    threadId: string | undefined,
    userText: string,
    assistantText: string,
  ): void {
    if (!userId) return;
    const p = recordConversation(userId, { threadId, userText, assistantText });
    Promise.resolve(p).catch((e) => {
      console.warn('[conversation-store] record failed:', e instanceof Error ? e.message : e);
    });
  }

  /**
   * Compact inbound history, then stream exactly like the base agent.
   *
   * IMPORTANT: return the original `MastraModelOutput` object from
   * `super.stream()` untouched. The AG-UI/CopilotKit runtime consumes
   * `response.fullStream` (a ReadableStream) and later reads
   * `response.text` / `usage` / `finishReason` for the finished run. Wrapping
   * the parts in our own AsyncGenerator (as this used to) replaced that
   * object with a bare generator, so `response.fullStream` was `undefined`
   * and every run died with "Cannot read properties of undefined
   * (reading 'Symbol(Symbol.asyncIterator)')".
   *
   * History recording uses the output's `text` promise instead of tapping
   * the stream, so it stays transparent.
   */
  override async stream(messages: any, options?: any): Promise<any> {
    const compacted = await compactMessages(
      Array.isArray(messages) ? messages : [messages],
      this.threadFrom(options),
    );
    const output = await super.stream(compacted, options);
    const userId = this.actorIdFrom(options);
    const threadId = this.threadFrom(options);
    const userText = lastUserText(compacted);
    // Fire-and-forget: resolve the final text once the run completes, then
    // persist the turn. Recording must never delay or fail the reply.
    void Promise.resolve((output as any)?.text)
      .then((t: string | undefined) => this.record(userId, threadId, userText, t ?? ''))
      .catch((e) => {
        console.warn('[conversation-store] record failed:', e instanceof Error ? e.message : e);
      });
    return output;
  }

  override async generate(messages: any, options?: any) {
    const compacted = await compactMessages(
      Array.isArray(messages) ? messages : [messages],
      this.threadFrom(options),
    );
    const userId = this.actorIdFrom(options);
    const threadId = this.threadFrom(options);
    const userText = lastUserText(compacted);
    const result = await super.generate(compacted, options);
    this.record(userId, threadId, userText, result?.text ?? '');
    return result;
  }
}
