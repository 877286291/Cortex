"use client";

import {File as FileIcon, Folder as FolderIcon, MagicWand} from "@gravity-ui/icons";

import {useEffect, useLayoutEffect, useRef, useState} from "react";

import type {ChatMessage, ChatMessageReasoning, ChatMessageSource} from "../data/chat";

import {
  ChainOfThought,
  ChatLoader,
  ChatMessage as ChatMessagePrimitive,
  ChatSource,
  ChatSources,
  Reasoning,
  TextShimmer,
} from "@heroui-pro/react";
import {Markdown} from "@heroui-pro/react/markdown";

import {chatStrings} from "../i18n/strings";
import {ensureWorkspaceEntries, resolveFileRef, useWorkspaceEntries, type FileRef} from "../lib/workspace-refs";

import {ChatAttachmentList} from "./chat-attachment-list";
import {MessageActions} from "./message-actions";

export interface ThreadMessageProps {
  message: ChatMessage;
  /** Regenerate the reply — offered only on the thread's last assistant turn. */
  onRegenerate?: () => void;
  /** Edit the user message (re-fills the composer) — user bubbles only. */
  onEdit?: () => void;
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
// correctly. The bubble pulls the tree in itself (ensureWorkspaceEntries) so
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
  const entries = useWorkspaceEntries();
  // The bubble must not depend on a sibling composer having loaded the tree:
  // on replay / first paint the shared cache can be empty, which would leave
  // `@` refs unresolved. Pull the tree in (idempotent + deduped) so they chip.
  useEffect(() => {
    if (!entries.length) ensureWorkspaceEntries();
  }, [entries.length]);
  return (
    <>
      {parseUserText(text, entries).map((seg, i) => {
        if (seg.kind === "skill") {
          // Same accent the composer's skill token uses (--accent-soft / --accent):
          // a plain gray wash read as "no color" next to the input box chips.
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
          // Success-green, matching the composer's @reference token and the
          // workspace tree's file icons.
          return (
            <span
              key={i}
              className="bg-[var(--success-soft)] text-[var(--success-soft-foreground)] inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline"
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

export function ThreadMessage({message, onRegenerate, onEdit, tight}: ThreadMessageProps) {
  // The Reasoning Disclosure is uncontrolled (defaultExpanded); track its
  // expanded state so the content box can land on the newest step when the
  // user opens a still-growing card (e.g. "意图说明" mid-run). Must run
  // before the early returns below (hooks can't follow a conditional return).
  const [reasoningExpanded, setReasoningExpanded] = useState(
    message.reasoning?.defaultExpanded ?? false,
  );

  // A streaming block that has produced no visible content yet (a
  // whitespace-only preamble turn between tool calls) and is not the tail
  // "live" message would render as a zero-height ghost — skip it entirely so
  // it can't stack a duplicate dots row or an extra gap between real blocks.
  if (
    message.status === "streaming" && !message.live &&
    !message.text?.trim() && !message.reasoning
  ) {
    return null;
  }
  // A finalized assistant block whose only content was tool calls (hidden from
  // the UI) would otherwise paint an empty avatar row — drop it.
  if (
    message.role === "assistant" && message.status === "complete" &&
    !message.text?.trim() && !message.markdown?.trim() &&
    !message.reasoning &&
    !message.listItems?.length && !message.image &&
    !message.sourceGroup && !message.sources?.length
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
        <ChatMessagePrimitive.Bubble>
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

  return (
    <ChatMessagePrimitive.Assistant className={tight ? "-mt-10" : undefined}>
      <ChatMessagePrimitive.Avatar
        alt={message.avatar?.alt ?? chatStrings.assistant.avatarAlt}
        fallback={message.avatar?.fallback ?? chatStrings.assistant.avatarFallback}
        show={message.showAvatar ?? false}
        src={message.avatar?.src}
      />

      <ChatMessagePrimitive.Body>
        {reasoning ? (
          // Collapsed in both states: while thinking the raw trace is
          // verbose (and usually not in the reply's language), so the
          // "思考中..." trigger + the live answer below carry the progress.
          // autoExpand off — otherwise the Disclosure re-opens itself on the
          // first reasoning token. A user click still expands it (and a
          // user-expanded block stays open on completion). (Reasoning is the
          // current API; ChainOfThought.Root is deprecated and its types no
          // longer carry autoExpand.)
          <Reasoning
            autoExpand={false}
            defaultExpanded={reasoning.defaultExpanded ?? false}
            key={message.id}
            onExpandedChange={setReasoningExpanded}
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
              <Reasoning.Indicator />
            </Reasoning.Trigger>
            <Reasoning.Content>
              <ReasoningContent
                expanded={reasoningExpanded}
                reasoning={reasoning}
                streaming={message.status === "streaming"}
              />
            </Reasoning.Content>
          </Reasoning>
        ) : null}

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
          </>
        ) : null}

        {message.status === "skeleton" ? (
          <ChatLoader.Skeleton label={message.loaderLabel ?? chatStrings.loading.pending} />
        ) : null}

        {message.status !== "streaming" && message.status !== "skeleton" ? (
          <>
            {message.markdown ? (
              <ChatMessagePrimitive.Content>
                <Markdown>{message.markdown}</Markdown>
              </ChatMessagePrimitive.Content>
            ) : message.text ? (
              <ChatMessagePrimitive.Content>
                <Markdown>{message.text}</Markdown>
              </ChatMessagePrimitive.Content>
            ) : null}

            {message.listItems?.length ? (
              <ChatMessagePrimitive.Content>
                <ol className="list-decimal space-y-1 pl-6">
                  {message.listItems.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ol>
              </ChatMessagePrimitive.Content>
            ) : null}

            {message.image ? (
              <ChatMessagePrimitive.Media>
                <img
                  alt={message.image.alt}
                  className="size-[341px] rounded-2xl object-cover"
                  src={message.image.src}
                />
              </ChatMessagePrimitive.Media>
            ) : null}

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

            {message.sources?.map((source, index) =>
              renderSource(source, `${source.title}-${index}`),
            )}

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
