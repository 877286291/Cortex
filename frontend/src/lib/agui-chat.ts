"use client";

import type {ToolPartState} from "@heroui-pro/react/chat-tool";

import type {AguiEvent, AguiMessage} from "./api";
import type {ChatMessage, ChatMessageAttachment, ChatMessageTool} from "../data/chat";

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
  status: "streaming" | "complete" | "error";
  error?: string;
}

function findLastMessageIndex(msgs: readonly LiveMessage[], id: string): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].id === id) return i;
  }
  return -1;
}

function findLastAssistantIndex(msgs: readonly LiveMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "assistant") return i;
  }
  return -1;
}

/** Index of the first message created during the current run. */
let runStartIndex = 0;

/**
 * Pure(ish) reducer: apply one AG-UI event, return the next message list.
 * `runStartIndex` is module-level but is (re)initialized by `beginRun` before
 * each stream, and `connect` replay streams contain RUN_STARTED boundaries.
 */
export function applyAguiEvent(msgs: LiveMessage[], ev: AguiEvent): LiveMessage[] {
  switch (ev.type) {
    case "RUN_STARTED": {
      runStartIndex = msgs.length;
      return msgs;
    }

    case "TEXT_MESSAGE_START": {
      if (ev.role === "user") {
        return [...msgs, {id: ev.messageId, role: "user", text: "", status: "complete", tools: []}];
      }
      return [
        ...msgs,
        {id: ev.messageId, role: "assistant", text: "", status: "streaming", tools: []},
      ];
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
      const idx = findLastAssistantIndex(msgs);
      // A tool call from a new run must not attach to the previous run's answer.
      if (idx < runStartIndex) {
        const id = `assistant-${ev.toolCallId}`;
        return [
          ...msgs,
          {id, role: "assistant", text: "", status: "streaming", tools: [
            {id: ev.toolCallId, name: ev.toolCallName, argsText: "", state: "input-streaming"},
          ]},
        ];
      }
      const tool: ToolCallState = {
        id: ev.toolCallId,
        name: ev.toolCallName,
        argsText: "",
        state: "input-streaming",
      };
      const next = msgs.slice();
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
  const next = msgs.map((m) => {
    if (m.status === "streaming") {
      changed = true;
      return {...m, status: "complete" as const};
    }
    return m;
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

/** Convert live state into the template's `ChatMessage` render shape. */
export function toUiMessages(msgs: readonly LiveMessage[]): ChatMessage[] {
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
      return {
        id: m.id,
        role: "assistant",
        text: m.text || undefined,
        tools: m.tools.length ? m.tools.map(toUiTool) : undefined,
        status: "streaming" as const,
      };
    }
    return {
      id: m.id,
      role: "assistant",
      markdown: m.text || undefined,
      tools: m.tools.length ? m.tools.map(toUiTool) : undefined,
      actions: "full" as const,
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
