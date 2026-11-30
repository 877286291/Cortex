"use client";

import type {ToolPartState} from "@heroui-pro/react/chat-tool";

import type {AguiEvent, AguiMessage} from "./api";
import type {
  ChatMessage,
  ChatMessageAttachment,
  ChatMessageReasoning,
  ChatMessageSource,
  ChatMessageSourceGroup,
  ChatMessageTool,
  ChatMessageToolGroup,
} from "../data/chat";
import {DEFAULT_AVATAR} from "../data/chat";
import {chatStrings} from "../i18n/strings";

/**
 * Local chat state driven by AG-UI events.
 *
 * One `LiveMessage` per `TEXT_MESSAGE_START` (user or assistant). Tool calls
 * attach to the most recent assistant message of the current run — matching
 * how the backend emits them (preamble text, then tool calls, then the
 * follow-up answer as a separate text message).
 */

export interface ToolCallState {
  id: string;
  name: string;
  argsText: string;
  input?: unknown;
  output?: string;
  errorText?: string;
  state: ToolPartState;
}

export interface LiveMessage {
  id: string;
  role: "user" | "assistant";
  /** Plain text shown in the UI bubble. */
  text: string;
  /** Text actually sent to the backend (may include @workspace refs). */
  backendText?: string;
  attachments?: ChatMessageAttachment[];
  tools: ToolCallState[];
  /** Accumulated chain-of-thought (model `reasoning_content`). */
  reasoning: string;
  /** Live-run timing for the "Thought for Ns" trigger (absent on replay). */
  reasoningStartAt?: number;
  reasoningEndAt?: number;
  status: "streaming" | "complete" | "error";
  error?: string;
}

function blankAssistant(id: string): LiveMessage {
  return {id, role: "assistant", text: "", tools: [], reasoning: "", status: "streaming"};
}

/**
 * The current run's "activity" message — the single assistant block that
 * collects the whole run's reasoning and tool calls, no matter how many model
 * turns (ReAct steps) produced them. Rendering then shows one
 * "思考了 Ns" + one "N 个工具调用" group per run, matching the template
 * showcase (which groups multiple tools into a single ChatToolGroup).
 *
 * Resolution order:
 *  1. a trailing fully-empty streaming assistant (the send-time placeholder),
 *  2. the run's previously created activity message (text answers may sit
 *     after it in the array, so it is not always the last message),
 *  3. create a new one.
 */
function ensureActivity(
  msgs: LiveMessage[],
  id: string,
): {next: LiveMessage[]; idx: number} {
  // Always hand back a fresh array: callers mutate `next[idx]`, and mutating
  // the previous state array in place would break React's change detection.
  //
  // 1. An activity already established this run ALWAYS wins. This matters
  //    because the model often emits a whitespace-only text token between
  //    reasoning phases, which opens a brand-new (trim-empty) assistant
  //    message; without this, that message would steal activity status and
  //    orphan the reasoning/tools that arrived before it.
  if (runActivityIndex >= 0 && runActivityIndex < msgs.length &&
      msgs[runActivityIndex].role === "assistant") {
    return {next: msgs.slice(), idx: runActivityIndex};
  }
  // 2. No activity yet: reuse the trailing empty placeholder, else create one.
  const last = msgs[msgs.length - 1];
  if (
    last && last.role === "assistant" && last.status === "streaming" &&
    !last.text.trim() && last.tools.length === 0 && !last.reasoning.trim()
  ) {
    return {next: msgs.slice(), idx: msgs.length - 1};
  }
  const next = [...msgs, blankAssistant(id)];
  return {next, idx: next.length - 1};
}

function findLastMessageIndex(msgs: readonly LiveMessage[], id: string): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].id === id) return i;
  }
  return -1;
}

/** Index of the current run's activity message (see `ensureActivity`). */
let runActivityIndex = -1;

/**
 * Pure(ish) reducer: apply one AG-UI event, return the next message list.
 * `runActivityIndex` is module-level but is reset by RUN_STARTED before each
 * stream, and `connect` replay streams contain RUN_STARTED boundaries.
 */
export function applyAguiEvent(msgs: LiveMessage[], ev: AguiEvent): LiveMessage[] {
  switch (ev.type) {
    case "RUN_STARTED": {
      runActivityIndex = -1;
      return msgs;
    }

    case "TEXT_MESSAGE_START": {
      if (ev.role === "user") {
        return [...msgs, {id: ev.messageId, role: "user", text: "", status: "complete", tools: [], reasoning: ""}];
      }
      // Reuse the pending "thinking" placeholder (sent with the user turn)
      // instead of stacking an empty assistant bubble on top of it. Only a
      // fully empty block qualifies — one that already carries the run's
      // reasoning/tools is the activity block and the answer goes beside it.
      const last = msgs[msgs.length - 1];
      if (
        last && last.role === "assistant" && last.status === "streaming" &&
        !last.text.trim() && last.tools.length === 0 && !last.reasoning.trim()
      ) {
        const next = msgs.slice();
        next[msgs.length - 1] = {...last, id: ev.messageId};
        return next;
      }
      return [...msgs, blankAssistant(ev.messageId)];
    }

    case "REASONING_START": {
      const {next, idx} = ensureActivity(msgs, ev.messageId);
      runActivityIndex = idx;
      const m = next[idx];
      next[idx] = {...m, reasoningStartAt: m.reasoningStartAt ?? Date.now()};
      return next;
    }

    case "REASONING_CONTENT": {
      if (runActivityIndex < 0 || runActivityIndex >= msgs.length) return msgs;
      const next = msgs.slice();
      next[runActivityIndex] = {
        ...next[runActivityIndex],
        reasoning: next[runActivityIndex].reasoning + ev.delta,
      };
      return next;
    }

    case "REASONING_END": {
      if (runActivityIndex < 0 || runActivityIndex >= msgs.length) return msgs;
      const next = msgs.slice();
      next[runActivityIndex] = {...next[runActivityIndex], reasoningEndAt: Date.now()};
      return next;
    }

    case "TEXT_MESSAGE_CONTENT": {
      const idx = findLastMessageIndex(msgs, ev.messageId);
      if (idx === -1) return msgs;
      const next = msgs.slice();
      next[idx] = {...next[idx], text: next[idx].text + ev.delta};
      return next;
    }

    case "TEXT_MESSAGE_END": {
      const idx = findLastMessageIndex(msgs, ev.messageId);
      if (idx === -1) return msgs;
      // Keep "streaming" until RUN_FINISHED — tool cards may still follow.
      return msgs;
    }

    case "TOOL_CALL_START": {
      // Every tool call of the run lands in the run's activity block, even
      // when it comes from a later ReAct turn — so multi-turn tool use shows
      // as one consolidated "N 个工具调用" group (template convention).
      const {next, idx} = ensureActivity(msgs, `assistant-${ev.toolCallId}`);
      runActivityIndex = idx;
      const tool: ToolCallState = {
        id: ev.toolCallId,
        name: ev.toolCallName,
        argsText: "",
        state: "input-streaming",
      };
      next[idx] = {...next[idx], tools: [...next[idx].tools, tool]};
      return next;
    }

    case "TOOL_CALL_ARGS": {
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        const ti = next[i].tools.findIndex((t) => t.id === ev.toolCallId);
        if (ti === -1) continue;
        const tool = next[i].tools[ti];
        const argsText = tool.argsText + ev.delta;
        let input: unknown;
        try {
          input = JSON.parse(argsText);
        } catch {
          /* partial JSON while streaming */
        }
        const tools = next[i].tools.slice();
        tools[ti] = {...tool, argsText, input};
        next[i] = {...next[i], tools};
        return next;
      }
      return msgs;
    }

    case "TOOL_CALL_END": {
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        const ti = next[i].tools.findIndex((t) => t.id === ev.toolCallId);
        if (ti === -1) continue;
        const tools = next[i].tools.slice();
        tools[ti] = {...tools[ti], state: "input-available"};
        next[i] = {...next[i], tools};
        return next;
      }
      return msgs;
    }

    case "TOOL_CALL_RESULT": {
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        const ti = next[i].tools.findIndex((t) => t.id === ev.toolCallId);
        if (ti === -1) continue;
        const tools = next[i].tools.slice();
        tools[ti] = {...tools[ti], output: ev.content, state: "output-available"};
        next[i] = {...next[i], tools};
        return next;
      }
      return msgs;
    }

    case "RUN_FINISHED": {
      return finalizeAll(msgs);
    }

    case "RUN_ERROR": {
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i].status !== "streaming") continue;
        next[i] = {
          ...next[i],
          status: "error",
          error: ev.message,
          text: next[i].text || `（运行出错：${ev.message}）`,
        };
        break;
      }
      return next;
    }
  }
}

/** Mark every streaming message as complete (called when a stream ends). */
export function finalizeAll(msgs: LiveMessage[]): LiveMessage[] {
  let changed = false;
  const next = msgs
    .map((m) => {
      if (m.status === "streaming") {
        changed = true;
        return {...m, status: "complete" as const};
      }
      return m;
    })
    // A "thinking" placeholder that never produced text/tools/reasoning
    // (e.g. the run errored before the first token) would render as a ghost
    // empty bubble — drop it.
    .filter((m) => {
      const ghost =
        m.role === "assistant" && m.status === "complete" &&
        !m.text.trim() && m.tools.length === 0 && !m.reasoning.trim();
      if (ghost) changed = true;
      return !ghost;
    });
  return changed ? next : msgs;
}

/** Serialize the conversation back into the AG-UI history for the next run. */
export function toAguiHistory(msgs: readonly LiveMessage[]): AguiMessage[] {
  const out: AguiMessage[] = [];
  for (const m of msgs) {
    if (m.role === "user") {
      const text = (m.backendText ?? m.text).trim();
      if (text) out.push({id: m.id, role: "user", content: text});
      continue;
    }
    if (m.tools.length) {
      out.push({
        id: m.id,
        role: "assistant",
        content: m.text,
        toolCalls: m.tools.map((t) => ({
          id: t.id,
          function: {name: t.name, arguments: t.argsText || "{}"},
        })),
      });
      for (const t of m.tools) {
        if (t.output !== undefined) {
          out.push({id: `${t.id}-result`, role: "tool", toolCallId: t.id, name: t.name, content: t.output});
        }
      }
    } else if (m.text.trim()) {
      out.push({id: m.id, role: "assistant", content: m.text});
    }
  }
  return out;
}

function toUiTool(t: ToolCallState): ChatMessageTool {
  return {
    argsText: t.argsText || undefined,
    errorText: t.errorText,
    input: t.input,
    output: t.output,
    state: t.state,
    toolName: t.name,
  };
}

/**
 * Template convention for tool display: a single tool renders as its own
 * ChatTool card, while two or more tools are consolidated into one
 * collapsible ChatToolGroup ("N 个工具调用").
 */
function toUiTools(tools: readonly ToolCallState[]): {
  tools?: readonly ChatMessageTool[];
  toolGroup?: ChatMessageToolGroup;
} {
  if (!tools.length) return {};
  if (tools.length === 1) return {tools: [toUiTool(tools[0]) as ChatMessageTool]};
  return {
    toolGroup: {
      active: tools.some((t) => t.state === "input-streaming"),
      label: chatStrings.tool.toolCalls(tools.length),
      tools: tools.map(toUiTool),
    },
  };
}

/**
 * Pull real citation URLs out of web-tool results (the model's `webSearch`
 * hits and pages it `fetchWeb`-ed), so replies that used the live web get a
 * template-style "N 个来源" group (showcase-9c) beneath the answer.
 */
const SOURCE_TOOLS = new Set(["webSearch", "fetchWeb"]);

function extractSources(tools: readonly ToolCallState[]): ChatMessageSource[] {
  const out: ChatMessageSource[] = [];
  for (const t of tools) {
    if (!SOURCE_TOOLS.has(t.name) || !t.output) continue;
    let data: unknown;
    try {
      data = JSON.parse(t.output);
    } catch {
      continue;
    }
    if (Array.isArray(data)) {
      // webSearch -> [{title, url, snippet, source}]
      for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const url = (item as {url?: unknown}).url;
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
        const it = item as {url: string; title?: unknown; snippet?: unknown};
        out.push({
          sourceType: "url",
          url,
          title: typeof it.title === "string" && it.title ? it.title : undefined,
          description: typeof it.snippet === "string" && it.snippet ? it.snippet : undefined,
        });
      }
    } else if (data && typeof data === "object") {
      // fetchWeb -> {url, finalUrl, ok, content}
      const d = data as {url?: unknown; finalUrl?: unknown; ok?: unknown};
      if (d.ok !== true) continue;
      const url = typeof d.finalUrl === "string" && d.finalUrl
        ? d.finalUrl
        : typeof d.url === "string" ? d.url : "";
      if (!/^https?:\/\//i.test(url)) continue;
      let title = url;
      try {
        title = new URL(url).host;
      } catch {
        /* keep raw url */
      }
      out.push({sourceType: "url", url, title});
    }
  }
  return out;
}

const MAX_SOURCES = 8;

/**
 * Sources are collected per user-delimited reply segment (across the whole
 * run, since web tools may fire in later ReAct turns) and attached to the
 * segment's answer message — mirroring the template, where the source group
 * sits with the answer text (showcase-9c). Falls back to the opening
 * activity block when the run produced no text answer.
 */
function segmentSourceGroups(msgs: readonly LiveMessage[]): Map<string, ChatMessageSourceGroup> {
  const groups = new Map<string, ChatMessageSourceGroup>();
  let sources: ChatMessageSource[] = [];
  let activityId: string | null = null;
  let answerId: string | null = null;
  const flush = () => {
    const shown = sources.slice(0, MAX_SOURCES);
    if (shown.length) {
      const target = answerId ?? activityId;
      if (target) {
        groups.set(target, {
          label: chatStrings.source.sources(shown.length),
          sources: shown,
        });
      }
    }
    sources = [];
    activityId = null;
    answerId = null;
  };
  for (const m of msgs) {
    if (m.role === "user") {
      flush();
      continue;
    }
    for (const s of extractSources(m.tools)) {
      if (!sources.some((x) => x.sourceType === "url" && s.sourceType === "url" && x.url === s.url)) {
        sources.push(s);
      }
    }
    if (activityId === null && (m.text.trim() || m.tools.length > 0 || m.reasoning.trim())) {
      activityId = m.id;
    }
    if (m.text.trim()) answerId = m.id;
  }
  flush();
  return groups;
}

/** Map accumulated reasoning into the template's ChainOfThought shape. */
function toUiReasoning(m: LiveMessage): ChatMessageReasoning | undefined {
  const text = m.reasoning.trim();
  if (!text) return undefined;
  const streaming = m.status === "streaming";
  let trigger: string = chatStrings.reasoning.fallback;
  if (streaming) {
    trigger = chatStrings.reasoning.streaming;
  } else if (m.reasoningStartAt && m.reasoningEndAt) {
    const seconds = Math.max(1, Math.round((m.reasoningEndAt - m.reasoningStartAt) / 1000));
    trigger = chatStrings.reasoning.thoughtFor(seconds);
  }
  return {
    defaultExpanded: streaming,
    steps: [{label: chatStrings.reasoning.stepLabel, content: text}],
    trigger,
  };
}

/**
 * One assistant avatar per reply. Within each user-message-delimited segment
 * only the FIRST assistant block that renders visible content (the run's
 * thinking/tool block when present, otherwise the answer) wears the avatar —
 * the text answer continues beneath it without a second "AI" icon, matching
 * the template where grouped tool blocks are avatar-less.
 */
function avatarMessageIds(msgs: readonly LiveMessage[]): Set<string> {
  const ids = new Set<string>();
  let pending = true;
  for (const m of msgs) {
    if (m.role === "user") {
      pending = true;
      continue;
    }
    if (pending && (m.text.trim() || m.tools.length > 0 || m.reasoning.trim())) {
      ids.add(m.id);
      pending = false;
    }
  }
  return ids;
}

/** Convert live state into the template's `ChatMessage` render shape. */
export function toUiMessages(msgs: readonly LiveMessage[]): ChatMessage[] {
  const avatarIds = avatarMessageIds(msgs);
  const sourceGroups = segmentSourceGroups(msgs);
  return msgs.map((m) => {
    if (m.role === "user") {
      return {
        id: m.id,
        role: "user",
        text: m.text || undefined,
        attachments: m.attachments,
      };
    }
    if (m.status === "streaming") {
      const {toolGroup, tools: uiTools} = toUiTools(m.tools);
      return {
        avatar: {src: DEFAULT_AVATAR},
        id: m.id,
        role: "assistant",
        // Before the first token: the "思考中..." shimmer + dots, like the
        // template demo. While reasoning streams, the ChainOfThought shows
        // the live thinking text instead of the shimmer.
        text: m.text || (m.reasoning.trim() ? undefined : chatStrings.loading.thinking),
        tools: uiTools,
        toolGroup,
        sourceGroup: sourceGroups.get(m.id),
        reasoning: toUiReasoning(m),
        status: "streaming" as const,
      };
    }
    // The substantive answer carries the action row; the avatar follows
    // avatarMessageIds (one per reply, on the opening block).
    const hasText = Boolean(m.text.trim());
    const {toolGroup, tools: uiTools} = toUiTools(m.tools);
    return {
      avatar: {src: DEFAULT_AVATAR},
      id: m.id,
      role: "assistant",
      markdown: m.text || undefined,
      tools: uiTools,
      toolGroup,
      sourceGroup: sourceGroups.get(m.id),
      reasoning: toUiReasoning(m),
      showAvatar: avatarIds.has(m.id),
      actions: hasText ? ("full" as const) : undefined,
    };
  });
}

/** Thread title/preview derived from the conversation. */
export function deriveThreadMeta(msgs: readonly LiveMessage[]): {title: string; preview: string} {
  const firstUser = msgs.find((m) => m.role === "user");
  const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant" && m.text.trim());
  const title = (firstUser?.text ?? "新对话").trim().replace(/\s+/g, " ");
  const preview = (lastAssistant?.text ?? title).trim().replace(/\s+/g, " ");
  return {
    title: title.slice(0, 30) || "新对话",
    preview: preview.slice(0, 80) || title.slice(0, 30),
  };
}
