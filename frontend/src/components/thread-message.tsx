"use client";

import {ChevronRight, Clock, File as FileIcon, Folder as FolderIcon, MagicWand} from "@gravity-ui/icons";

import {memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";

import type {ChatMessage, ChatMessageFile, ChatMessageReasoning, ChatMessageSource} from "../data/chat";

import {
  ChainOfThought,
  ChatLoader,
  ChatMessage as ChatMessagePrimitive,
  ChatSource,
  ChatSources,
  Reasoning,
  TextShimmer,
  useAppLayout,
} from "@heroui-pro/react";
import {ExecutionTimeline} from "./execution-timeline";
import {FileIcon as WorkspaceFileIcon} from "./workspace-tree/file-icon";
import {Markdown} from "./chat-markdown";

import {chatStrings, formatDuration} from "../i18n/strings";
import {resolveFileRef, useWorkspaceEntries, type FileRef} from "../lib/workspace-refs";
import {useOpenWorkspacePreview} from "../lib/workspace-preview";

import {ChatAttachmentList} from "./chat-attachment-list";
import {MessageActions} from "./message-actions";

export interface ThreadMessageProps {
  message: ChatMessage;
  /** Regenerate the reply — offered only on the thread's last assistant turn. */
  onRegenerate?: () => void;
  /** Edit the user message (re-fills the composer) — user bubbles only.
   *  Must be a STABLE reference (see the memo below). */
  onEdit?: (text: string) => void;
  /**
   * Same-reply continuation: the previous VISIBLE row is also an assistant
   * row (thinking card → merged "意图说明" card → answer). The list container's
   * gap-8 is TURN spacing; the template keeps blocks of one reply 8px apart
   * inside a single Body. Tight rows pull up with -mt-10 (= gap-8 32px minus
   * the two 8px assistant row paddings, so the visible gap settles at the
   * template's 8px Body gap).
   */
  tight?: boolean;
}

// ── User-message token chips ───────────────────────────────────────────────
// The composer serializes its chips into the plain message text: a `/skill`
// command at the very start (the backend only parses a skill command there —
// see SKILL_CMD_RE) and `@path` file/folder refs anywhere (the backend
// resolves those against the workspace, paths may contain spaces). The
// bubble re-renders them as chips so a live send and a backend replay look
// identical — replay only ever carries the raw text.
//
// `@` refs are resolved against the known workspace entries the same way the
// composer's tokenizer does, so directory names containing spaces chip
// correctly. The bubble can request the shared workspace index itself so
// it never depends on a sibling composer; while entries are still empty
// (first paint) a `@` ref still chips over its raw extent rather than
// degrading to plain text.
const SKILL_HEAD_RE = /^\/([一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63})(?=\s|$)/;

type UserTextSegment =
  | {kind: "text"; text: string}
  | {kind: "skill"; name: string}
  | {kind: "file"; text: string; isDir: boolean};

function parseUserText(text: string, entries: readonly FileRef[]): UserTextSegment[] {
  const segments: UserTextSegment[] = [];
  let rest = text;
  const skill = SKILL_HEAD_RE.exec(rest);
  if (skill) {
    segments.push({kind: "skill", name: skill[1]});
    rest = rest.slice(skill[0].length);
  }
  let last = 0;
  let i = 0;
  while (i < rest.length) {
    if (rest[i] !== "@") {
      i += 1;
      continue;
    }
    const candidate = rest.slice(i + 1).split(/[@\n]/)[0];
    let end = -1;
    let display = "";
    let isDir = false;
    const res = entries.length ? resolveFileRef(entries, candidate) : null;
    if (res) {
      const e = i + 1 + res.end;
      if (e >= rest.length || /\s/.test(rest[e])) {
        end = e;
        display = `@${res.file.path}${res.file.isDir ? "/" : ""}`;
        isDir = res.file.isDir;
      }
    }
    if (end < 0) {
      // No workspace entries yet (first paint / tree still loading) or the path
      // isn't in the tree: best-effort chip over the raw `@`-ref extent (up to
      // the next `@`/newline) so CJK and space-containing paths still read as
      // chips, not prose. (The old ASCII-only regex couldn't match CJK and left
      // such refs as plain text.)
      const raw = candidate.replace(/\s+$/, "");
      if (raw) {
        end = i + 1 + raw.length;
        display = `@${raw}`;
        isDir = raw.endsWith("/");
      }
    }
    if (end < 0) {
      i += 1;
      continue;
    }
    if (i > last) segments.push({kind: "text", text: rest.slice(last, i)});
    segments.push({kind: "file", text: display, isDir});
    last = end;
    i = end;
  }
  if (last < rest.length) segments.push({kind: "text", text: rest.slice(last)});
  if (!segments.length) segments.push({kind: "text", text});
  return segments;
}

/** A user bubble with `/skill` and `@file` tokens rendered as chips. */
function UserMessageText({text}: {text: string}) {
  const {entries} = useWorkspaceEntries();
  // A user bubble re-renders on every SSE token of the reply below it — the
  // token scan is cheap, but keep it out of the render path anyway.
  const segments = useMemo(() => parseUserText(text, entries), [text, entries]);
  return (
    <>
      {segments.map((seg, i) => {
        if (seg.kind === "skill") {
          return (
            <span
              key={i}
              className="bg-[var(--accent-soft)] text-[var(--accent)] inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline"
            >
              <MagicWand className="size-3.5 shrink-0" />
              <span className="truncate font-mono text-sm">{`/${seg.name}`}</span>
            </span>
          );
        }
        if (seg.kind === "file") {
          return (
            <span
              key={i}
              className="border-border bg-surface text-foreground inline-flex border max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline"
              title={seg.text}
            >
              {seg.isDir ? (
                <FolderIcon className="size-3.5 shrink-0" />
              ) : (
                <FileIcon className="size-3.5 shrink-0" />
              )}
              <span className="truncate font-mono text-sm">{seg.text}</span>
            </span>
          );
        }
        return <span key={i}>{seg.text}</span>;
      })}
    </>
  );
}

function renderSource(source: ChatMessageSource, key: string) {
  if (source.sourceType === "url") {
    return (
      <ChatSource
        key={key}
        description={source.description}
        href={source.url}
        sourceType="url"
        title={source.title}
      />
    );
  }

  return <ChatSource key={key} sourceType="document" title={source.title} />;
}

/**
 * ChainOfThought body. Raw model reasoning is verbose, so it is always
 * clamped to a short scrollable box (auto-following the tail while
 * streaming) instead of dumping the whole trace and pushing the rest of
 * the page away.
 *
 * Two kinds of content keep growing: the live reasoning trace (streaming)
 * and the merged "意图说明" card of an in-flight run (a new step per ReAct
 * turn, flagged `growing`). While either grows: opening the card lands on
 * the NEWEST step (not the first), and the box follows new content as long
 * as the user is at the tail — scrolling up to read an older step pauses
 * the follow.
 */
function ReasoningContent({
  reasoning,
  streaming,
  expanded,
}: {
  reasoning: ChatMessageReasoning;
  streaming: boolean;
  expanded: boolean;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const wasExpanded = useRef(false);
  const following = streaming || reasoning.growing === true;

  useLayoutEffect(() => {
    const el = boxRef.current;
    const justOpened = expanded && !wasExpanded.current;
    wasExpanded.current = expanded;
    if (!el || !following) return;
    if (justOpened) {
      // Freshly opened: land on the newest step, not the first.
      el.scrollTop = el.scrollHeight;
      return;
    }
    // Follow the live content only while the user is at the tail.
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [reasoning.steps, following, expanded]);

  return (
    <div ref={boxRef} className="max-h-60 w-full overflow-y-auto overscroll-contain">
      <ChainOfThought.Steps>
        {reasoning.steps.map((step) => (
          <ChainOfThought.Step key={step.label} label={step.label}>
            {step.content}
          </ChainOfThought.Step>
        ))}
      </ChainOfThought.Steps>
    </div>
  );
}

/**
 * The run's elapsed time — the whole task, from the first model token to the
 * last tool result (backend wall clock, so it is right on replay too).
 *
 * Ticks once a second while `endedAt` is unset (the run is still going) and
 * freezes on the backend's end stamp afterwards. Only one row per reply
 * carries it, so at most one interval runs per conversation.
 */
function RunTiming({startedAt, endedAt}: {startedAt: number; endedAt?: number}) {
  // Only the RUNNING case needs a clock of its own: once `endedAt` arrives the
  // duration is derived from the props, so a finished row never re-renders.
  const [now, setNow] = useState(startedAt);

  useEffect(() => {
    if (endedAt != null) return;
    // Immediate first tick (so the label isn't "0 秒" for a whole second) +
    // one per second after that. Both fire from a timer callback, never
    // synchronously in the effect body.
    const kick = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearTimeout(kick);
      clearInterval(id);
    };
  }, [endedAt]);

  const label = formatDuration(Math.max(0, (endedAt ?? now) - startedAt));
  return (
    <span className="text-muted inline-flex items-center gap-1.5 text-xs tabular-nums">
      <Clock className="size-3.5 shrink-0" />
      {endedAt == null ? chatStrings.run.running(label) : chatStrings.run.elapsed(label)}
    </span>
  );
}

/**
 * Sample `text` to at most one value per `intervalMs` (trailing edge, so the
 * final state is always exact). Re-parsing a growing document on every
 * streaming delta would peg the main thread on long replies.
 */
function useSampledText(text: string, intervalMs = 250): string {
  const [sampled, setSampled] = useState(text);
  const lastAt = useRef(0);

  useEffect(() => {
    const wait = intervalMs - (Date.now() - lastAt.current);
    if (wait <= 0) {
      lastAt.current = Date.now();
      setSampled(text);
      return;
    }
    const id = setTimeout(() => {
      lastAt.current = Date.now();
      setSampled(text);
    }, wait);
    return () => clearTimeout(id);
  }, [text, intervalMs]);

  return sampled;
}

/**
 * Live Markdown for a streaming answer: the in-progress text is parsed as it
 * grows, so headings/lists/tables take shape while they stream instead of
 * piling up as a raw wall of text. Incomplete syntax (an open code fence, a
 * half-written table) renders as-is for one sample and settles when the
 * run finishes (the complete branch re-renders the full text).
 */
function StreamingMarkdown({text}: {text: string}) {
  const sampled = useSampledText(text);
  return <Markdown>{sampled}</Markdown>;
}

function DeliveryCard({file}: {file: ChatMessageFile}) {
  const openPreview = useOpenWorkspacePreview();
  const layout = useAppLayout();
  const {version, artifactId, temporaryDays} = file;
  return (
    <button
      type="button"
      title={file.path}
      onClick={() => {
        openPreview?.(file.path, version ? {version, artifactId} : undefined);
        layout?.setAsideOpen(true);
      }}
      className="border-border bg-surface hover:border-accent flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl border p-3 text-left transition-colors"
    >
      <span className="bg-surface-secondary grid size-9 shrink-0 place-items-center rounded-lg [&_svg]:size-5">
        <WorkspaceFileIcon name={file.path} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{file.name}</span>
        <span className="text-muted block text-xs">
          {version ? `归档版本 v${version}` : temporaryDays
            ? `临时文件 · 修改满 ${temporaryDays} 天后可能清理`
            : "工作区当前文件"}
        </span>
        {file.archiveError && (
          <span className="text-warning block text-xs">未归档 · {file.archiveError}</span>
        )}
      </span>
      <ChevronRight className="text-muted size-4 shrink-0" aria-hidden />
    </button>
  );
}

function ThreadMessageInner({message, onRegenerate, onEdit, tight}: ThreadMessageProps) {
  // Controlled Reasoning Disclosure: `reasoningExpanded` is the single source
  // of truth for both the trigger/panel state (isExpanded) and whether the
  // (potentially huge) raw trace is mounted. It follows a data-driven default
  // (toUiReasoning) — the "意图说明" card and a still-thinking block are
  // expanded; a block whose answer has started, or a finished run, is
  // collapsed — until the user toggles the card, after which it stays where
  // the user left it. Must run before the early returns below (hooks can't
  // follow a conditional return).
  const [reasoningExpanded, setReasoningExpanded] = useState(
    message.reasoning?.defaultExpanded ?? false,
  );
  const [reasoningUserToggled, setReasoningUserToggled] = useState(false);
  const handleReasoningToggle = useCallback((open: boolean) => {
    setReasoningUserToggled(true);
    setReasoningExpanded(open);
  }, []);

  // A message can TRANSFORM into a card mid-life (a preamble text row becomes
  // the merged "意图说明" card once TOOL_CALL_START marks it), and a thinking
  // block flips from expanded to collapsed the moment the answer starts. Sync
  // the state whenever the default flips — render-phase adjustment (the
  // documented prop->state pattern) — but never override the user's choice.
  const defaultExpanded = message.reasoning?.defaultExpanded;
  const prevDefaultExpanded = useRef(defaultExpanded);
  if (prevDefaultExpanded.current !== defaultExpanded) {
    prevDefaultExpanded.current = defaultExpanded;
    if (!reasoningUserToggled) setReasoningExpanded(Boolean(defaultExpanded));
  }

  // A FINALIZED message's body never changes, yet ThreadMessage re-renders on
  // every SSE token of the live reply (new messages array -> new props).
  // Parsing that body's Markdown on every such render is the main streaming
  // cost on a long thread, so the completed body is memoized on the (stable)
  // text. Streaming messages keep completedText = "" (the streaming branch
  // uses StreamingMarkdown), so this memo stays inert while they stream.
  const completedText =
    message.status === "streaming" ? "" : message.markdown ?? message.text ?? "";
  const completedBody = useMemo(
    () =>
      completedText ? (
        <ChatMessagePrimitive.Content>
          <Markdown>{completedText}</Markdown>
        </ChatMessagePrimitive.Content>
      ) : null,
    [completedText],
  );

  // A streaming block that has produced no visible content yet (a
  // whitespace-only preamble turn between tool calls) and is not the tail
  // "live" message would render as a zero-height ghost — skip it entirely so
  // it can't stack a duplicate dots row or an extra gap between real blocks.
  if (
    message.status === "streaming" && !message.live &&
    !message.text?.trim() && !message.execution && !message.reasoning && !message.fileGroup && !message.sourceGroup
  ) {
    return null;
  }
  // Skip empty assistant rows, but keep standalone execution and timing rows.
  if (
    message.role === "assistant" && message.status === "complete" && message.runStartedAt == null &&
    !message.text?.trim() && !message.markdown?.trim() &&
    !message.execution && !message.reasoning && !message.sourceGroup && !message.fileGroup
  ) {
    return null;
  }
  if (message.role === "user") {
    const userText = message.text ?? "";
    return (
      <ChatMessagePrimitive.User>
        {message.attachments?.length ? (
          <ChatAttachmentList attachments={message.attachments} className="mb-2" />
        ) : null}
        <ChatMessagePrimitive.Bubble className="cortex-question">
          <ChatMessagePrimitive.Content>
            <UserMessageText text={userText} />
          </ChatMessagePrimitive.Content>
        </ChatMessagePrimitive.Bubble>
        {userText.trim() ? (
          // Edit (re-fills the composer; the resend lands as a new turn) +
          // Copy — right-aligned under the bubble like the assistant row.
          <div className="mt-1">
            <MessageActions text={userText} variant="minimal" onEdit={onEdit} />
          </div>
        ) : null}
      </ChatMessagePrimitive.User>
    );
  }

  const reasoning = message.reasoning;
  // The run's elapsed time (ticking while the task runs, frozen once it ends).
  const runTiming = message.runStartedAt == null ? null : (
    <RunTiming startedAt={message.runStartedAt} endedAt={message.runEndedAt} />
  );

  // Off-screen FINALIZED rows opt out of layout/paint (browser-native
  // content-visibility); the intrinsic-size hint remembers each row's real
  // height after first render. Streaming rows are excluded — they are the
  // tail the user is watching and their height changes constantly.
  const rowClass =
    [
      tight ? "-mt-10" : null,
      message.status !== "streaming"
        ? "[content-visibility:auto] [contain-intrinsic-size:auto_220px]"
        : null,
    ].filter(Boolean).join(" ") || undefined;

  return (
    <ChatMessagePrimitive.Assistant className={rowClass}>
      <ChatMessagePrimitive.Avatar
        alt={message.avatar?.alt ?? chatStrings.assistant.avatarAlt}
        fallback={message.avatar?.fallback ?? chatStrings.assistant.avatarFallback}
        show={message.showAvatar ?? false}
        src={message.avatar?.src}
      />

      <ChatMessagePrimitive.Body className="cortex-answer">
        {reasoning ? (
          // Controlled (isExpanded): the card follows the data-driven default
          // (expanded while thinking, collapsed once the answer starts / the
          // run completes) until the user toggles it. autoExpand stays off so
          // the library's MutationObserver auto-open and its
          // collapse-on-complete don't fight our state — `onExpandedChange`
          // then fires ONLY on a real user click.
          <Reasoning
            className="cortex-trace"
            autoExpand={false}
            isExpanded={reasoningExpanded}
            key={message.id}
            onExpandedChange={handleReasoningToggle}
            status={message.status === "streaming" ? "streaming" : "complete"}
          >
            <Reasoning.Trigger>
              <Reasoning.Loader />
              <Reasoning.Label>
                {({isStreaming}) =>
                  isStreaming ? (
                    <TextShimmer>{reasoning.trigger}</TextShimmer>
                  ) : (
                    reasoning.trigger
                  )
                }
              </Reasoning.Label>
              {reasoning.growing !== undefined && (
                <span className="text-muted text-xs tabular-nums">{reasoning.steps.length} 步</span>
              )}
              <Reasoning.Indicator />
            </Reasoning.Trigger>
            <Reasoning.Content>
              {/* The raw trace (tens of KB per turn on a long run) is kept
                  OUT of the DOM while collapsed: a thread of hundreds of
                  turns would otherwise pin megabytes of text in the page.
                  Mounting on expand lands on the newest step via
                  ReasoningContent's justOpened logic. */}
              {reasoningExpanded ? (
                <ReasoningContent
                  expanded
                  reasoning={reasoning}
                  streaming={message.status === "streaming"}
                />
              ) : null}
            </Reasoning.Content>
          </Reasoning>
        ) : null}

        {message.execution && <ExecutionTimeline steps={message.execution} timing={runTiming} />}

        {message.status === "streaming" ? (
          <>
            {/* Whitespace-only turns (model preambles before tool calls)
                would render as invisible blank lines — skip them. The
                pre-token "思考中..." placeholder keeps the shimmer; real
                in-progress answer text renders as live Markdown. */}
            {message.text?.trim() ? (
              message.text === chatStrings.loading.thinking ? (
                <TextShimmer>{message.text}</TextShimmer>
              ) : (
                <ChatMessagePrimitive.Content>
                  <StreamingMarkdown text={message.text} />
                </ChatMessagePrimitive.Content>
              )
            ) : null}
            {/* One "working" indicator per reply: only the tail streaming
                message shows the dots (see toUiMessages `live`). */}
            {message.live ? <ChatLoader.Dots /> : null}
            {!message.execution && runTiming}
          </>
        ) : null}

        {message.status !== "streaming" ? completedBody : null}

        {message.sourceGroup ? (
          <ChatSources defaultExpanded={false}>
            <ChatSources.Trigger>{message.sourceGroup.label}</ChatSources.Trigger>
            <ChatSources.Content>
              <ChatSources.List>
                {message.sourceGroup.sources.map((source, index) =>
                  renderSource(
                    source,
                    source.sourceType === "url"
                      ? `${source.url}-${index}`
                      : `${source.title}-${index}`,
                  ),
                )}
              </ChatSources.List>
            </ChatSources.Content>
          </ChatSources>
        ) : null}
        {message.fileGroup && message.fileGroup.files.length > 0 ? (
          <div className="cortex-deliveries mt-2 min-w-0 rounded-2xl p-3">
            <div className="mb-2 flex items-center gap-2 text-sm font-medium">
              <span className="bg-[var(--cortex-success)] size-2 rounded-full" />
              {message.fileGroup.label}
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-2">
              {message.fileGroup.files.map((file) => (
                <DeliveryCard key={file.path} file={file} />
              ))}
            </div>
          </div>
        ) : null}
        {message.status !== "streaming" ? (
          <>
            {!message.execution && runTiming}

            {message.actions ? (
              <MessageActions
                text={message.markdown ?? message.text ?? ""}
                variant={message.actions}
                onRegenerate={onRegenerate}
              />
            ) : null}
          </>
        ) : null}
      </ChatMessagePrimitive.Body>
    </ChatMessagePrimitive.Assistant>
  );
}

/**
 * Memoized: with toUiMessages' reference-stable output, a streaming token
 * only changes the TAIL row's `message` reference — every other row of a
 * long thread skips re-render entirely (the fix for "the page lags once a
 * conversation grows").
 */
export const ThreadMessage = memo(ThreadMessageInner);
