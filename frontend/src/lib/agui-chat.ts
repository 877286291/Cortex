"use client";

import type {AguiEvent, AguiMessage, TodoItem} from "./api";
import type {
  ChatMessage,
  ChatMessageAttachment,
  ChatMessageFile,
  ChatMessageFileGroup,
  ChatMessageReasoning,
  ChatMessageReasoningStep,
  ChatMessageSource,
  ChatMessageSourceGroup,
  ToolUiState,
} from "../data/chat";
import {executionSteps} from "./execution-steps";
import {DEFAULT_AVATAR} from "../data/chat";
import {chatStrings} from "../i18n/strings";

/**
 * Shared avatar object. toUiMessages is reference-stable (see below): entries
 * that are unchanged keep their PREVIOUS object, and that is decided by a
 * shallow field comparison — so every sub-value it embeds must be referentially
 * stable across calls. A per-entry `{src: DEFAULT_AVATAR}` literal would never
 * compare equal and would defeat the memoization of the whole row.
 */
const ASSISTANT_AVATAR = {src: DEFAULT_AVATAR};

/**
 * Local chat state driven by AG-UI events.
 *
 * One `LiveMessage` per `TEXT_MESSAGE_START` (user or assistant). Tool calls
 * attach to the run's single "activity" message. A multi-step run produces
 * several model turns ("think → tool → think → tool → answer"); the backend
 * emits each turn's `reasoning_content` as its own REASONING block and the
 * reducer keeps them as separate `ReasoningPhase`s — but RENDERING merges
 * the whole run's phases into ONE consolidated "思考了 Ns" card per reply
 * showing RAW reasoning_content only. A turn's visible preamble ("我先看看
 * 代码…") stays its own message but is marked on the turn's TOOL_CALL_START;
 * all of a run's preambles are then merged into ONE collapsed "意图说明" card
 * (each turn's intent as a numbered step) instead of one card per turn.
 */

export interface ToolCallState {
  id: string;
  name: string;
  argsText: string;
  input?: unknown;
  output?: string;
  errorText?: string;
  state: ToolUiState;
}

/**
 * One model turn's thinking: the `reasoning_content` block of a single
 * ReAct turn. Phases are tracked per turn (correct timers, replay
 * boundaries) but rendered merged into ONE "思考了 Ns" card per run.
 */
export interface ReasoningPhase {
  /** Backend id of this turn's REASONING block (its REASONING_* messageId). */
  blockId?: string;
  /** Raw model reasoning text of this turn. */
  text: string;
  /** Wall-clock start of this phase's thinking (epoch ms). */
  startAt?: number;
  /** Wall-clock end of this phase's thinking (epoch ms). */
  endAt?: number;
  /** Id of the run that produced this phase (replay-boundary guard). */
  runId?: string;
}

export interface LiveMessage {
  id: string;
  role: "user" | "assistant";
  /** Plain text shown in the UI bubble. */
  text: string;
  /** Text actually sent to the backend (may include @workspace refs). */
  backendText?: string;
  /** The cancelled turn has no answer row to host the normal retry button. */
  stoppedBeforeAnswer?: boolean;
  attachments?: ChatMessageAttachment[];
  tools: ToolCallState[];
  /**
   * Per-turn thinking blocks (model `reasoning_content`), one entry per
   * ReAct turn of the run — each renders as its own thinking card.
   */
  reasoningPhases: ReasoningPhase[];
  /**
   * True when this message is a turn's preamble (the model's "我先看看
   * 代码…" intent line, emitted right before the turn's tool call). Marked
   * on the turn's TOOL_CALL_START; a run's preambles are merged into ONE
   * collapsed "意图说明" card (the first preamble renders it, the rest fold
   * into it as extra steps).
   */
  preamble?: boolean;
  /**
   * The agent's TODO checklist (latest TODO_UPDATE of this run). NOT rendered
   * inside the thread — it feeds the TaskPanel docked above the composer
   * (latestTodosInfo picks the newest run's list).
   */
  todos?: TodoItem[];
  /** Id of the run this activity block was established for (see `ensureActivity`). */
  runId?: string;
  /**
   * Wall-clock bounds (epoch ms) of the RUN this activity block belongs to —
   * the whole task (model turns + tool calls + approval waits), not just the
   * thinking. `runEndedAt` is unset while the run streams, which is what makes
   * the "已运行 N 秒" indicator tick live; both come from the backend's
   * RUN_STARTED / RUN_FINISHED metadata so a replay shows the real duration.
   */
  runStartedAt?: number;
  runEndedAt?: number;
  acceptance?: import("./tasks").Acceptance;
  status: "streaming" | "complete" | "error";
  error?: string;
}

function blankAssistant(id: string): LiveMessage {
  return {id, role: "assistant", text: "", tools: [], reasoningPhases: [], status: "streaming"};
}

/** True when the message carries rendered thinking content (raw text). */
function hasThinking(m: LiveMessage): boolean {
  return m.reasoningPhases.some((p) => p.text.trim() !== "");
}

/**
 * Does this assistant row paint anything at all? Mirrors ThreadMessage's two
 * early returns (streaming row without text/thinking and not the tail → null;
 * finalized row with no body → null) so the run timer can be parked on a row
 * that is actually visible instead of on one that renders nothing.
 */
function paintsRow(m: LiveMessage, isTail: boolean): boolean {
  if (m.tools.length) return true;
  if (m.role !== "assistant") return false;
  if (m.status === "streaming") {
    return isTail || Boolean(m.text?.trim()) || hasThinking(m);
  }
  return Boolean(m.text?.trim()) || hasThinking(m);
}

/** Id for defensively created messages (reducer has no caller-provided id). */
function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The current run's "activity" message — the single assistant block that
 * collects the whole run's reasoning (all model turns merged) and tool
 * calls. Rendering shows one consolidated "思考了 Ns" card per run with the
 * raw reasoning only; each turn's preamble stays a regular bubble.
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
  // 1. An activity already established THIS RUN ALWAYS wins. This matters
  //    because the model often emits a whitespace-only text token between
  //    reasoning phases, which opens a brand-new (trim-empty) assistant
  //    message; without this, that message would steal activity status and
  //    orphan the reasoning/tools that arrived before it.
  //    The run-identity check is the guard against a boundary-less replay
  //    (history rebuilt without RUN_STARTED frames): without it, every later
  //    turn's reasoning would fold into the first run's block and its
  //    "思考了 Ns" timer would span hours across runs.
  if (
    currentRunId !== null &&
    runActivityIndex >= 0 &&
    runActivityIndex < msgs.length &&
    msgs[runActivityIndex].role === "assistant" &&
    msgs[runActivityIndex].runId === currentRunId
  ) {
    return {next: msgs.slice(), idx: runActivityIndex};
  }
  // 2. No activity yet: reuse the trailing empty placeholder, else create one.
  const last = msgs[msgs.length - 1];
  if (
    last && last.role === "assistant" && last.status === "streaming" &&
    !last.text.trim() && last.tools.length === 0 && !last.reasoningPhases.length
  ) {
    const next = msgs.slice();
    next[msgs.length - 1] = {
      ...last, runId: currentRunId ?? undefined, runStartedAt: currentRunStartedAt ?? undefined,
    };
    return {next, idx: msgs.length - 1};
  }
  const created = blankAssistant(id);
  created.runId = currentRunId ?? undefined;
  created.runStartedAt = currentRunStartedAt ?? undefined;
  const next = [...msgs, created];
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
 * Id of the run the current activity belongs to (set by RUN_STARTED). Null
 * while no RUN_STARTED has been seen — e.g. a boundary-less history replay,
 * where each turn must establish its OWN block instead of folding into the
 * previous one (that bug rendered "思考了 N 天" spanning multiple runs).
 */
let currentRunId: string | null = null;
/**
 * Wall-clock start of the CURRENT run (epoch ms), taken from RUN_STARTED's
 * metadata. Null when the frame carries none (a recording made before run
 * timing existed) — the client never invents a start, because on a replay
 * `Date.now()` would be the replay instant, not the run.
 */
let currentRunStartedAt: number | null = null;

/** Stamp the current run's timing onto its activity message (RUN_FINISHED/ERROR). */
function stampRunTiming(msgs: LiveMessage[], endedAt: number | null): LiveMessage[] {
  if (currentRunStartedAt == null) return msgs;
  if (runActivityIndex < 0 || runActivityIndex >= msgs.length) return msgs;
  const m = msgs[runActivityIndex];
  if (m.runStartedAt === currentRunStartedAt && m.runEndedAt === endedAt) return msgs;
  const next = msgs.slice();
  next[runActivityIndex] = {...m, runStartedAt: currentRunStartedAt, runEndedAt: endedAt ?? undefined};
  return next;
}

/** Drop the run-scoped reducer state (call when the conversation buffer resets). */
export function resetRunState(): void {
  runActivityIndex = -1;
  currentRunId = null;
  currentRunStartedAt = null;
  sourceCache.clear();
  // toUiMessages' reference-stable caches: the previous thread's entries must
  // not be handed out as "unchanged" for the fresh buffer.
  preambleReasoningSlot = null;
  prevUiIn = null;
  prevUiOut = null;
  prevGroups = null;
  prevFileGroups = null;
}

/**
 * Pure(ish) reducer: apply one AG-UI event, return the next message list.
 * `runActivityIndex`/`currentRunId` are module-level; RUN_STARTED resets
 * them before each run, and `resetRunState()` covers conversation resets.
 */
export function applyAguiEvent(msgs: LiveMessage[], ev: AguiEvent): LiveMessage[] {
  switch (ev.type) {
    case "RUN_ATTACHED": return msgs;
    case "RUN_STARTED": {
      runActivityIndex = -1;
      currentRunId = ev.runId || null;
      currentRunStartedAt = ev.metadata?.runStartedAt ?? null;
      return msgs;
    }

    case "TODO_UPDATE": {
      // Attach the checklist to this run's activity message; the TaskPanel
      // above the composer reads the newest list (latestTodosInfo). Frame
      // history replay rebuilds the same state per run. The todo tool's
      // TOOL_CALL_START creates the activity before its result, so the index
      // is normally already set — the defensive branch only guards truncated
      // replays.
      const todos = Array.isArray(ev.todos) ? ev.todos : [];
      if (runActivityIndex >= 0 && runActivityIndex < msgs.length) {
        const next = msgs.slice();
        next[runActivityIndex] = {...next[runActivityIndex], todos};
        return next;
      }
      const {next, idx} = ensureActivity(msgs, genId("assistant"));
      runActivityIndex = idx;
      next[idx] = {...next[idx], todos};
      return next;
    }

    case "TEXT_MESSAGE_START": {
      if (ev.role === "user") {
        return [...msgs, {id: ev.messageId, role: "user", text: "", status: "complete", tools: [], reasoningPhases: []}];
      }
      // Reuse the pending "thinking" placeholder (sent with the user turn)
      // instead of stacking an empty assistant bubble on top of it. Only a
      // fully empty block qualifies — one that already carries the run's
      // reasoning/tools is the activity block and the answer goes beside it.
      const last = msgs[msgs.length - 1];
      if (
        last && last.role === "assistant" && last.status === "streaming" &&
        !last.text.trim() && last.tools.length === 0 && !last.reasoningPhases.length
      ) {
        const next = msgs.slice();
        next[msgs.length - 1] = {...last, id: ev.messageId};
        return next;
      }
      return [...msgs, blankAssistant(ev.messageId)];
    }

    case "REASONING_START": {
      // Each REASONING block is one model turn's thinking - open a NEW
      // phase (per-turn timer). Phases are merged into one card at render
      // time (toUiReasoning).
      const {next, idx} = ensureActivity(msgs, ev.messageId);
      runActivityIndex = idx;
      const m = next[idx];
      // Prefer the backend's wall-clock start (carried verbatim in replay) —
      // Date.now() here would measure the instant replay, not the real run.
      next[idx] = {
        ...m,
        reasoningPhases: [
          ...m.reasoningPhases,
          {
            blockId: ev.messageId,
            text: "",
            startAt: ev.metadata?.reasoningStartedAt ?? Date.now(),
            runId: currentRunId ?? undefined,
          },
        ],
      };
      return next;
    }

    case "REASONING_CONTENT": {
      if (runActivityIndex < 0 || runActivityIndex >= msgs.length) return msgs;
      const m = msgs[runActivityIndex];
      const phases = m.reasoningPhases.slice();
      const last = phases[phases.length - 1];
      // A delta never belongs to a phase of another run (boundary-less
      // replay: each turn keeps its own card instead of folding into the
      // first run's block).
      if (!last || (currentRunId ?? "") !== (last.runId ?? "")) {
        phases.push({text: "", runId: currentRunId ?? undefined});
      } else {
        phases[phases.length - 1] = {...last, text: last.text + ev.delta};
      }
      const next = msgs.slice();
      next[runActivityIndex] = {...m, reasoningPhases: phases};
      return next;
    }

    case "REASONING_END": {
      if (runActivityIndex < 0 || runActivityIndex >= msgs.length) return msgs;
      const m = msgs[runActivityIndex];
      const phases = m.reasoningPhases.slice();
      const lastIdx = phases.length - 1;
      if (lastIdx < 0) return msgs;
      phases[lastIdx] = {...phases[lastIdx], endAt: ev.metadata?.reasoningEndedAt ?? Date.now()};
      const next = msgs.slice();
      next[runActivityIndex] = {...m, reasoningPhases: phases};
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
      // Mark the previous turn's preamble (its text-only assistant message,
      // emitted just before this tool call) so it renders as its own
      // collapsed card. Only text-only, non-thinking, unmarked streaming
      // messages qualify — never the activity (which carries
      // reasoning/tools). Every tool call of the run lands in the activity
      // block, even when it comes from a later ReAct turn.
      let withPreamble = msgs;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const cand = msgs[i];
        if (
          cand.role === "assistant" && cand.status === "streaming" &&
          cand.text.trim() && cand.tools.length === 0 &&
          !hasThinking(cand) && !cand.preamble
        ) {
          const marked = msgs.slice();
          marked[i] = {...cand, preamble: true};
          withPreamble = marked;
          break;
        }
      }
      const {next, idx} = ensureActivity(withPreamble, `assistant-${ev.toolCallId}`);
      runActivityIndex = idx;
      const act = next[idx];
      const tool: ToolCallState = {
        id: ev.toolCallId,
        name: ev.toolCallName,
        argsText: "",
        state: "input-streaming",
      };
      next[idx] = {...act, tools: [...act.tools, tool]};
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

    case "TOOL_APPROVAL_REQUEST": {
      // A gated tool (exec) is blocked until the user approves — show the
      // Approve/Reject card on its tool row.
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        const ti = next[i].tools.findIndex((t) => t.id === ev.toolCallId);
        if (ti === -1) continue;
        const tools = next[i].tools.slice();
        tools[ti] = {...tools[ti], state: "requires-action"};
        next[i] = {...next[i], tools};
        return next;
      }
      return msgs;
    }

    case "TOOL_QUESTION_REQUEST": {
      // A question tool (askUserQuestion) is blocked until the user picks an
      // option (or types one) — show the question card on its tool row.
      const next = msgs.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        const ti = next[i].tools.findIndex((t) => t.id === ev.toolCallId);
        if (ti === -1) continue;
        const tools = next[i].tools.slice();
        tools[ti] = {...tools[ti], state: "requires-question"};
        next[i] = {...next[i], tools};
        return next;
      }
      return msgs;
    }

    case "RUN_FINISHED": {
      // Close a still-open thinking timer with the run's real wall-clock end
      // (carried in metadata by durable replays) — without this, a replayed
      // run gets finalized with Date.now() ≈ timer start and renders
      // "思考了 1 秒".
      const endedAt = ev.metadata?.reasoningEndedAt;
      const base = endedAt ? closeOpenTimers(msgs, endedAt) : msgs;
      // Freeze the task timer at the run's real end (see stampRunTiming).
      const finished = finalizeAll(stampRunTiming(base, ev.metadata?.runEndedAt ?? null));
      if (ev.outcome?.type !== "cancelled") {
        const tail = finished.at(-1);
        if (tail?.role !== "assistant" || !ev.metadata?.acceptance) return finished;
        return [...finished.slice(0, -1), {...tail, acceptance: ev.metadata.acceptance}];
      }
      const stopped = clearStaleApprovals(finished);
      const tail = stopped.at(-1);
      // Before the first token, finalizeAll drops the empty placeholder. Keep
      // the retry affordance on the remaining question or activity instead.
      if (!tail || (tail.role === "assistant" && tail.text.trim() && !tail.preamble)) return stopped;
      return [...stopped.slice(0, -1), {...tail, stoppedBeforeAnswer: true}];
    }

    case "RUN_ERROR": {
      const endedAt = ev.metadata?.reasoningEndedAt;
      const base = stampRunTiming(
        endedAt ? closeOpenTimers(msgs, endedAt) : msgs,
        ev.metadata?.runEndedAt ?? null,
      );
      const next = base.slice();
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

/**
 * Close every still-open thinking phase timer with a recorded wall-clock end
 * (e.g. a run that ends without its final REASONING_END frame). Phases whose
 * REASONING_END already closed the timer are untouched.
 */
function closeOpenTimers(msgs: LiveMessage[], endedAt: number): LiveMessage[] {
  let changed = false;
  const next = msgs.map((m) => {
    if (!m.reasoningPhases.some((p) => p.startAt && !p.endAt)) return m;
    changed = true;
    return {
      ...m,
      reasoningPhases: m.reasoningPhases.map((p) =>
        p.startAt && !p.endAt ? {...p, endAt: endedAt} : p,
      ),
    };
  });
  return changed ? next : msgs;
}

/** Mark every streaming message as complete (called when a stream ends). */
export function finalizeAll(msgs: LiveMessage[]): LiveMessage[] {
  let changed = false;
  const next = msgs
    .map((orig) => {
      let m = orig;
      if (m.status === "streaming") {
        changed = true;
        m = {...m, status: "complete" as const};
      }
      // Close open thinking timers so the finished card reads "思考了 N 秒"
      // instead of the bare fallback label.
      if (m.reasoningPhases.some((p) => p.startAt && !p.endAt)) {
        changed = true;
        m = {
          ...m,
          reasoningPhases: m.reasoningPhases.map((p) =>
            p.startAt && !p.endAt ? {...p, endAt: Date.now()} : p,
          ),
        };
      }
      // Same for the run timer: a stream that ends without RUN_FINISHED (the
      // user pressed stop, the transport died) would otherwise leave "已运行"
      // counting forever on a row that is already complete.
      if (m.runStartedAt != null && m.runEndedAt == null) {
        changed = true;
        m = {...m, runEndedAt: Date.now()};
      }
      return m;
    })
    // A "thinking" placeholder that never produced text/tools/reasoning
    // (e.g. the run errored before the first token) would render as a ghost
    // empty bubble — drop it.
    .filter((m) => {
      const ghost =
        m.role === "assistant" && m.status === "complete" &&
        !m.text.trim() && m.tools.length === 0 && !hasThinking(m);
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

/** Flip one tool call to a new state (used for optimistic approval/question clicks). */
export function setToolState(msgs: LiveMessage[], toolCallId: string, state: ToolUiState): LiveMessage[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const ti = msgs[i].tools.findIndex((t) => t.id === toolCallId);
    if (ti === -1) continue;
    const next = msgs.slice();
    const tools = next[i].tools.slice();
    tools[ti] = {...tools[ti], state};
    next[i] = {...next[i], tools};
    return next;
  }
  return msgs;
}

/** Tool states that only make sense while the run that created them is live. */
const STALE_PENDING_STATES: readonly ToolUiState[] = ["requires-action", "requires-question"];

/**
 * After a reconnect/replay, any pending approval or question is stale — the
 * backend run died with the previous page load, so the card can never be
 * resolved. Demote those tools to a plain waiting state.
 */
export function clearStaleApprovals(msgs: LiveMessage[]): LiveMessage[] {
  let changed = false;
  const next = msgs.map((m) => {
    if (!m.tools.some((t) => STALE_PENDING_STATES.includes(t.state))) return m;
    changed = true;
    return {
      ...m,
      tools: m.tools.map((t) =>
        STALE_PENDING_STATES.includes(t.state) ? {...t, state: "input-available" as const} : t,
      ),
    };
  });
  return changed ? next : msgs;
}

// Search hits belong in the timeline. Only fetched documents can support an answer.
const SOURCE_TOOLS = new Set(["fetchWeb", "domain_search"]);

// toolCallId -> sources parsed from that tool's output (null when the output
// is not parseable JSON). A tool's output is written ONCE (TOOL_CALL_RESULT)
// and never mutated, while toUiMessages re-runs on every SSE token — caching
// by the unique id stops a big webSearch/fetchWeb payload being re-parsed on
// every frame of a long streaming reply.
const sourceCache = new Map<string, ChatMessageSource[] | null>();

function parseToolSources(output: string): ChatMessageSource[] | null {
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    return null;
  }
  const out: ChatMessageSource[] = [];
  if (!data || typeof data !== "object") return out;
  const record = data as Record<string, unknown>;
  const grouped = Array.isArray(record.sources);
  const pages: unknown[] = Array.isArray(record.sources) ? record.sources : [record];
  for (const item of pages) {
    if (!item || typeof item !== "object") continue;
    const page = item as Record<string, unknown>;
    if (grouped ? page.fetched !== true || page.source !== "web" || !page.evidence : page.ok !== true || !page.content) continue;
    const url = page.finalUrl || page.url;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
    try {
      out.push({sourceType: "url", url, title: new URL(url).host});
    } catch {
      // Ignore malformed tool output.
    }
  }
  return out;
}

function extractSources(tools: readonly ToolCallState[]): ChatMessageSource[] {
  const out: ChatMessageSource[] = [];
  for (const t of tools) {
    if (!SOURCE_TOOLS.has(t.name) || !t.output) continue;
    let parsed = sourceCache.get(t.id);
    if (parsed === undefined) {
      parsed = parseToolSources(t.output);
      sourceCache.set(t.id, parsed);
    }
    if (parsed) out.push(...parsed);
  }
  return out;
}

/**
 * Workspace-file tools whose result carries the touched file's path. The
 * model's `write` (create/overwrite) and `edit` (replace) tools return
 * {path, ...} — so, mirroring how web tools yield citation sources, the
 * clickable file list under a reply is built from these results.
 */
const FILE_TOOLS = new Set(["write", "edit"]);

// Tool ids can recur across threads. Cache only for the lifetime of this tool object.
const fileCache = new WeakMap<ToolCallState, ChatMessageFile | null>();

function delivery(path: string, data: Record<string, unknown>, label?: string): ChatMessageFile {
  const file: ChatMessageFile = {path, name: label || path.slice(path.lastIndexOf("/") + 1)};
  for (const key of ["version", "artifactId", "temporaryDays"] as const) {
    const value = data[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) file[key] = value;
  }
  if (typeof data.archiveError === "string" && data.archiveError) file.archiveError = data.archiveError;
  return file;
}

function parseToolFile(output: string): ChatMessageFile | null {
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const path = (data as {path?: unknown}).path;
  if (typeof path !== "string" || !path) return null;
  return delivery(path, data as Record<string, unknown>);
}

function extractFiles(tools: readonly ToolCallState[]): ChatMessageFile[] {
  const out: ChatMessageFile[] = [];
  for (const t of tools) {
    if (t.name === "present_files") {
      out.push(...presentation(t).files);
      continue;
    }
    if (!FILE_TOOLS.has(t.name) || !t.output) continue;
    let parsed = fileCache.get(t);
    if (parsed === undefined) {
      parsed = parseToolFile(t.output);
      fileCache.set(t, parsed);
    }
    if (parsed) out.push(parsed);
  }
  return out;
}

const MAX_SOURCES = 8;

type Presentation = {files: ChatMessageFile[]; links: ChatMessageSource[]};
const presentations = new WeakMap<ToolCallState, Presentation>();

function presentation(tool: ToolCallState): Presentation {
  const cached = presentations.get(tool);
  if (cached) return cached;
  const result: Presentation = {files: [], links: []};
  presentations.set(tool, result);
  if (!tool.output) return result;
  let data;
  try {
    data = JSON.parse(tool.output);
  } catch {
    return result;
  }
  if (data?.kind !== "present_files" || !Array.isArray(data.items)) return result;
  for (const item of data.items) {
    const path = item?.target;
    if (typeof path !== "string" || !path.trim()) continue;
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (item.kind === "link" && /^https?:\/\//i.test(path)) {
      result.links.push({sourceType: "url", url: path, title: label || path,
        description: typeof item.description === "string" ? item.description : undefined});
    } else if (item.kind === "file") {
      result.files.push(delivery(path, item, label));
    }
  }
  return result;
}

/**
 * Sources are collected per user-delimited reply segment (across the whole
 * run, since web tools may fire in later ReAct turns) and attached to the
 * segment's answer message — mirroring the template, where the source group
 * sits with the answer text (showcase-9c). Falls back to the opening
 * activity block when the run produced no text answer.
 */
function segmentSourceGroups(
  msgs: readonly LiveMessage[],
  prevGroups: Map<string, ChatMessageSourceGroup> | null,
): Map<string, ChatMessageSourceGroup> {
  const groups = new Map<string, ChatMessageSourceGroup>();
  let sources: ChatMessageSource[] = [];
  let links: ChatMessageSource[] = [];
  let activityId: string | null = null;
  let answerId: string | null = null;
  let answerText = "";
  const flush = () => {
    const cited = new Set(Array.from(answerText.matchAll(/\]\((https?:\/\/[^\s)]+)\)/gi), match => match[1]));
    const referenced = sources.filter(s => s.sourceType === "url" && cited.has(s.url));
    answerText = "";
    const shown = [...links, ...referenced.slice(0, MAX_SOURCES)].filter((source, index, all) =>
      source.sourceType !== "url" || all.findIndex((s) => s.sourceType === "url" && s.url === source.url) === index,
    );
    links = [];
    if (shown.length) {
      const target = answerId ?? activityId;
      if (target) {
        const label = chatStrings.source.sources(shown.length);
        // Reference-stable group: the source ELEMENTS come from sourceCache
        // (stable refs), so an unchanged segment can hand back the previous
        // group object — toUiMessages' entry reuse compares by reference.
        const prev = prevGroups?.get(target);
        const same =
          prev !== undefined && prev.label === label &&
          prev.sources.length === shown.length &&
          prev.sources.every((s, i) => s === shown[i]);
        groups.set(target, same ? prev : {label, sources: shown});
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
    for (const tool of m.tools) {
      if (tool.name === "present_files") links.push(...presentation(tool).links);
    }
    for (const s of extractSources(m.tools)) {
      if (!sources.some((x) => x.sourceType === "url" && s.sourceType === "url" && x.url === s.url)) {
        sources.push(s);
      }
    }
    if (activityId === null && (m.text.trim() || m.tools.length > 0 || hasThinking(m))) {
      activityId = m.id;
    }
    if (!m.preamble && m.text.trim()) {
      answerId = m.id;
      answerText = m.text;
    }
  }
  flush();
  return groups;
}

/**
 * Mirror of segmentSourceGroups for workspace files: a segment's write/edit
 * results are collected across the whole run (the tools may fire in later
 * ReAct turns) and attached to the segment's answer message — falling back to
 * the opening activity block when the run produced no text answer. Paths are
 * kept in first-seen order with the last delivered version and label.
 */
function segmentFileGroups(
  msgs: readonly LiveMessage[],
  prevGroups: Map<string, ChatMessageFileGroup> | null,
): Map<string, ChatMessageFileGroup> {
  const groups = new Map<string, ChatMessageFileGroup>();
  let files: ChatMessageFile[] = [];
  let activityId: string | null = null;
  let answerId: string | null = null;
  const flush = () => {
    const uniq = [...new Map(files.map((file) => [file.path, file])).values()];
    if (uniq.length) {
      const target = answerId ?? activityId;
      if (target) {
        const label = chatStrings.file.label;
        // Reference-stable group (see segmentSourceGroups): an unchanged
        // segment hands back the previous object so toUiMessages' entry reuse
        // (which compares fields by reference) keeps holding.
        const prev = prevGroups?.get(target);
        const same =
          prev !== undefined &&
          prev.label === label &&
          prev.files.length === uniq.length &&
          prev.files.every((f, i) => f === uniq[i]);
        groups.set(target, same ? prev : {label, files: uniq});
      }
    }
    files = [];
    activityId = null;
    answerId = null;
  };
  for (const m of msgs) {
    if (m.role === "user") {
      flush();
      continue;
    }
    files.push(...extractFiles(m.tools));
    if (activityId === null && (m.text.trim() || m.tools.length > 0 || hasThinking(m))) {
      activityId = m.id;
    }
    if (!m.preamble && m.text.trim()) answerId = m.id;
  }
  flush();
  return groups;
}

/**
 * Map the run's thinking phases into ONE consolidated ChainOfThought card:
 * every model turn's raw `reasoning_content` (in turn order) is the content.
 * Turn preambles are not part of the card — they stay regular bubbles in
 * the thread. The trigger spans the whole run: first phase start to last
 * phase end.
 *
 * Output is cached per source message: toUiMessages re-runs on every SSE
 * token and its entry-reuse compares the reasoning field by REFERENCE, so an
 * unchanged message must yield the exact same object. (WeakMap — entries
 * disappear with their message.)
 */
const reasoningCache = new WeakMap<LiveMessage, ChatMessageReasoning | undefined>();

function toUiReasoning(m: LiveMessage): ChatMessageReasoning | undefined {
  if (reasoningCache.has(m)) return reasoningCache.get(m);
  const text = m.reasoningPhases
    .map((p) => p.text.trim())
    .filter((t) => t !== "")
    .join("\n\n");
  if (!text) {
    reasoningCache.set(m, undefined);
    return undefined;
  }
  const streaming = m.status === "streaming";
  let trigger: string = chatStrings.reasoning.fallback;
  if (streaming) {
    trigger = chatStrings.reasoning.streaming;
  } else {
    const startAt = m.reasoningPhases.find((p) => p.startAt)?.startAt;
    const endAt = [...m.reasoningPhases].reverse().find((p) => p.endAt)?.endAt;
    if (startAt && endAt) {
      const seconds = Math.max(1, Math.round((endAt - startAt) / 1000));
      trigger = chatStrings.reasoning.thoughtFor(seconds);
    }
  }
  const steps: ChatMessageReasoningStep[] = [
    {label: chatStrings.reasoning.stepLabel, content: text},
  ];
  // Follow the answer: expanded while the model is still thinking (no answer
  // body yet), collapsed once the body starts or the run completes. The card
  // tracks this default until the user toggles it manually (see
  // ThreadMessage). `m.text` is append-only, so this flips true -> false at
  // most once — no oscillation to fight the user.
  const answerStarted = m.text.trim() !== "";
  const value: ChatMessageReasoning = {
    defaultExpanded: streaming && !answerStarted,
    steps,
    trigger,
  };
  reasoningCache.set(m, value);
  return value;
}

/**
 * A run's turn preambles ("我先看一下代码…") merged into ONE "意图说明"
 * card: every ReAct turn's intent is a numbered step, so a multi-step run
 * shows a single card instead of one per turn.
 *
 * Show the plan while it grows, then fold it into a summary. Manual
 * disclosure choices take precedence in ThreadMessage.
 */
function toMergedPreambleReasoning(texts: string[], growing: boolean): ChatMessageReasoning | undefined {
  if (!texts.length) return undefined;
  return {
    defaultExpanded: growing,
    growing,
    steps: texts.map((t, i) => ({label: chatStrings.preamble.step(i + 1), content: t})),
    trigger: chatStrings.preamble.trigger,
  };
}

/**
 * Reference-stable wrapper: toUiMessages' entry reuse compares the reasoning
 * field by REFERENCE, so an unchanged card must yield the same object.
 *
 * Keyed by CONTENT, not by the texts array: toUiMessages rebuilds its
 * per-segment `texts` array on EVERY call, so array identity is useless and
 * would leak (a strong-ref Map over one fresh array per token). Elements
 * never change — a segment's preambles only grow — so the joined content
 * (plus the growing flag) fully determines the output. A single slot is
 * enough: the hot path is same-turn tokens with unchanged content.
 */
let preambleReasoningSlot: {key: string; growing: boolean; value: ChatMessageReasoning} | null = null;

function toMergedPreambleReasoningCached(texts: string[], growing: boolean): ChatMessageReasoning | undefined {
  if (!texts.length) return undefined;
  const key = texts.join("\u0000");
  if (preambleReasoningSlot && preambleReasoningSlot.key === key &&
    preambleReasoningSlot.growing === growing) {
    return preambleReasoningSlot.value;
  }
  const value = toMergedPreambleReasoning(texts, growing)!;
  preambleReasoningSlot = {key, growing, value};
  return value;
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
    if (pending && (m.tools.length || m.text.trim() || hasThinking(m))) {
      ids.add(m.id);
      pending = false;
    }
  }
  return ids;
}

/**
 * Id of the tail streaming assistant message, i.e. the reply's single live
 * "working" indicator. During a long run every in-flight block (the activity
 * message with thinking/tools, each preamble text message, the trailing
 * placeholder) has status "streaming"; only the last one may show the
 * loading dots — otherwise the thread stacks one "• • •" row per model turn.
 */
function liveMessageId(msgs: readonly LiveMessage[]): string | null {
  let id: string | null = null;
  for (const m of msgs) {
    if (m.role === "assistant" && m.status === "streaming") id = m.id;
  }
  return id;
}

// Previous-call state for entry reuse (module-level: toUiMessages has one
// caller, the chat page, and the messages array is that page's state).
let prevUiIn: readonly LiveMessage[] | null = null;
let prevUiOut: ChatMessage[] | null = null;
let prevGroups: Map<string, ChatMessageSourceGroup> | null = null;
let prevFileGroups: Map<string, ChatMessageFileGroup> | null = null;

/**
 * Convert live state into the template's `ChatMessage` render shape.
 *
 * REFERENCE-STABLE: the messages array only grows at the tail or replaces an
 * element in place, so an unchanged `LiveMessage` keeps its object identity.
 * For every entry whose rendered fields are all unchanged, this hands back
 * the PREVIOUS entry object instead of a fresh one. Combined with
 * `React.memo(ThreadMessage)` that cuts a streaming token from "re-render
 * every row of the thread" to "re-render the one row that changed" — the
 * difference between O(1) and O(thread length) per token on a long
 * conversation (the reported "page lags once a thread grows").
 *
 * Reuse is decided by a shallow field comparison of the freshly built entry
 * against the previous entry with the same id — deliberately NOT by
 * re-deriving each field's dependencies, so a new field can never be
 * forgotten and render stale.
 */
export function toUiMessages(msgs: readonly LiveMessage[]): ChatMessage[] {
  if (msgs === prevUiIn && prevUiOut) return prevUiOut;
  const avatarIds = avatarMessageIds(msgs);
  const sourceGroups = segmentSourceGroups(msgs, prevGroups);
  const fileGroups = segmentFileGroups(msgs, prevFileGroups);
  const liveId = liveMessageId(msgs);

  // A run's turn preambles merge into ONE card: group them per user-
  // delimited segment; the FIRST preamble of a segment renders the merged
  // card (all that segment's preambles as numbered steps), the rest render
  // nothing (they are folded into the first card).
  let seg = 0;
  const preambleSeg = new Map<string, number>();
  const segPreambles = new Map<number, string[]>();
  // Per segment, whether the run is still in flight (finalizeAll clears
  // every streaming status on RUN_FINISHED/RUN_ERROR). The merged "意图说明"
  // card keeps one more step landing per ReAct turn while its segment
  // streams, so its content box can follow the tail.
  const segStreaming = new Map<number, boolean>();
  // Show the run clock exactly once. Prefer the execution timeline for
  // tool runs, otherwise attach it to the last visible reply row.
  const segRunStart = new Map<number, number>();
  const segRunEnd = new Map<number, number>();
  const segTimingRow = new Map<number, LiveMessage>();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "user") { seg += 1; continue; }
    if (m.status === "streaming") segStreaming.set(seg, true);
    if (m.preamble && m.text.trim()) {
      preambleSeg.set(m.id, seg);
      const arr = segPreambles.get(seg) ?? [];
      arr.push(m.text.trim());
      segPreambles.set(seg, arr);
    }
    if (m.runStartedAt != null && !segRunStart.has(seg)) segRunStart.set(seg, m.runStartedAt);
    if (m.runEndedAt != null && !segRunEnd.has(seg)) segRunEnd.set(seg, m.runEndedAt);
    if (!segTimingRow.get(seg)?.tools.length && paintsRow(m, i === msgs.length - 1)) {
      segTimingRow.set(seg, m);
    }
  }
  // messageId -> the segment's run bounds.
  const segRunTiming = new Map<string, {startedAt: number; endedAt?: number}>();
  for (const [s, {id}] of segTimingRow) {
    const startedAt = segRunStart.get(s);
    if (startedAt != null) segRunTiming.set(id, {startedAt, endedAt: segRunEnd.get(s)});
  }
  const preambleFirst = new Set<string>();
  {
    const seen = new Set<number>();
    for (const m of msgs) {
      const s = preambleSeg.get(m.id);
      if (s === undefined || seen.has(s)) continue;
      seen.add(s);
      preambleFirst.add(m.id);
    }
  }

  let prevById: Map<string, ChatMessage> | null = null;
  if (prevUiOut) {
    prevById = new Map<string, ChatMessage>();
    for (const c of prevUiOut) prevById.set(c.id, c);
  }
  const reuseIfSame = (fresh: ChatMessage): ChatMessage => {
    const prev = prevById?.get(fresh.id);
    if (!prev) return fresh;
    if (Object.keys(prev).length !== Object.keys(fresh).length) return fresh;
    for (const k in fresh) {
      if ((prev as Record<string, unknown>)[k] !== (fresh as Record<string, unknown>)[k]) return fresh;
    }
    return prev;
  };

  const out: ChatMessage[] = [];
  for (const m of msgs) {
    if (m.role === "user") {
      out.push(reuseIfSame({
        id: m.id,
        role: "user",
        text: m.text || undefined,
        attachments: m.attachments,
      }));
      continue;
    }
    // A run's preambles render as ONE merged "意图说明" card, at the first
    // preamble's position (right after the thinking card); the others render
    // nothing. Its text is complete by the time it is marked (the backend
    // closes the message before the turn's first TOOL_CALL_START), so the
    // card renders complete — no shimmer/spinner.
    const timing = segRunTiming.get(m.id);
    const execution = executionSteps(m.tools, m.status === "streaming");
    if (m.preamble && m.text.trim()) {
      if (!preambleFirst.has(m.id)) continue;
      const pseg = preambleSeg.get(m.id)!;
      out.push(reuseIfSame({
        avatar: ASSISTANT_AVATAR,
        id: m.id,
        role: "assistant",
        sourceGroup: sourceGroups.get(m.id),
        execution,
        fileGroup: fileGroups.get(m.id),
        reasoning: toMergedPreambleReasoningCached(
          segPreambles.get(pseg) ?? [],
          segStreaming.get(pseg) === true,
        ),
        showAvatar: avatarIds.has(m.id),
        runStartedAt: timing?.startedAt,
        runEndedAt: timing?.endedAt,
        status: "complete" as const,
      }));
      continue;
    }
    if (m.status === "streaming") {
      out.push(reuseIfSame({
        avatar: ASSISTANT_AVATAR,
        id: m.id,
        live: m.id === liveId,
        role: "assistant",
        // Before the first token: the "思考中..." shimmer + dots, like the
        // template demo. While the thinking card is shown, skip the shimmer
        // so it doesn't duplicate content.
        showAvatar: avatarIds.has(m.id),
        text: m.text || (hasThinking(m) || execution ? undefined : chatStrings.loading.thinking),
        sourceGroup: sourceGroups.get(m.id),
        execution,
        fileGroup: fileGroups.get(m.id),
        reasoning: toUiReasoning(m),
        runStartedAt: timing?.startedAt,
        runEndedAt: timing?.endedAt,
        status: "streaming" as const,
      }));
      continue;
    }
    // Finalized (complete/error): one block per message — the consolidated
    // thinking card (when present) plus the answer. The avatar follows
    // avatarMessageIds (one per reply, on the opening block); the answer
    // carries the action row.
    const hasText = Boolean(m.text.trim());
    out.push(reuseIfSame({
      avatar: ASSISTANT_AVATAR,
      id: m.id,
      role: "assistant",
      markdown: m.text || undefined,
      acceptance: m.acceptance,
      sourceGroup: sourceGroups.get(m.id),
      execution,
      fileGroup: fileGroups.get(m.id),
      reasoning: toUiReasoning(m),
      showAvatar: avatarIds.has(m.id),
      runStartedAt: timing?.startedAt,
      runEndedAt: timing?.endedAt,
      actions: hasText ? ("full" as const) : undefined,
    }));
  }
  prevUiIn = msgs;
  prevUiOut = out;
  prevGroups = sourceGroups;
  prevFileGroups = fileGroups;
  return out;
}

export interface ThreadTodos {
  /** Id of the activity message carrying this list (panel reset key). */
  key: string;
  todos: TodoItem[];
  outcome?: import("./tasks").Task["status"];
  /** True while the run that produced the list is still streaming. */
  streaming: boolean;
}

/**
 * The thread's current task list: the NEWEST message carrying TODO_UPDATE
 * todos (each run's frames update that run's activity message in place, so a
 * follow-up run without a todo tool keeps the previous list visible).
 * Feeds the TaskPanel docked above the composer.
 */
export function latestTodosInfo(msgs: readonly LiveMessage[]): ThreadTodos | null {
  let outcome: ThreadTodos["outcome"];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "user") outcome = undefined;
    else if (m.status === "error") outcome = "failed";
    else if (m.acceptance) outcome = m.acceptance.outcome;
    if (m.todos?.length) {
      return {key: m.id, todos: m.todos, outcome, streaming: m.status === "streaming"};
    }
  }
  return null;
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
