"use client";

import type {ChatAttachmentListItem} from "./chat-attachment-list";
import type {ChatStatus} from "@heroui-pro/react";
import type {ChangeEvent} from "react";

import {
  Bulb,
  File as FileIcon,
  Folder as FolderIcon,
  Globe,
  MagicWand,
  Paperclip,
  Shield,
  ShieldCheck,
} from "@gravity-ui/icons";
import {ListBox, Select} from "@heroui/react";
import {PromptInput, TokenFieldValue, usePromptInputTokens} from "@heroui-pro/react";
import {useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent} from "react";

import {CHAT_MODELS, CHAT_THINKING_MODES, type ThinkingMode} from "../data/chat";
import {chatStrings} from "../i18n/strings";
import {getAutoApprove, setAutoApprove} from "../lib/auto-approve";
import {getModelChoice, setModelChoice} from "../lib/model-choice";
import {getThinkingMode, setThinkingMode} from "../lib/thinking-choice";
import {
  WORKSPACE_REF_MIME,
  WORKSPACE_TREE_CHANGED_EVENT,
  skillsApi,
  workspaceApi,
  type SkillInfo,
} from "../lib/api";
import {
  flattenEntries,
  isSpace,
  resolveFileRef,
  resolveSkill,
  setWorkspaceEntries,
  tokenizePlainText,
  type FileRef,
} from "../lib/workspace-refs";

import {ChatAttachmentList} from "./chat-attachment-list";

const MAX_SKILL_MENU_ITEMS = 8;

/** A prefill that is exactly a skill command (market card: `/name `). */
const SKILL_PREFILL_RE = /^\/([一-鿿a-z0-9][一-鿿a-z0-9-]{0,63})\s*$/i;

const SKILL_NAME_RE = /^([一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]*)/;

function filterSkills(all: SkillInfo[], query: string): SkillInfo[] {
  const q = query.toLowerCase();
  if (!q) return all.slice(0, MAX_SKILL_MENU_ITEMS);
  const starts: SkillInfo[] = [];
  const contains: SkillInfo[] = [];
  for (const s of all) {
    const name = s.name.toLowerCase();
    if (name.startsWith(q)) starts.push(s);
    else if (name.includes(q) || s.description.toLowerCase().includes(q)) contains.push(s);
  }
  return [...starts, ...contains].slice(0, MAX_SKILL_MENU_ITEMS);
}

/** Chip values the composer can insert: a skill or a workspace entry. */
type ComposerToken = SkillInfo | FileRef;

function filterFiles(all: FileRef[], query: string): FileRef[] {
  // No display cap (unlike the skill menu): the @ menu mirrors the workspace
  // tree, and the suggestions popover scrolls (max-h on TokenSuggestions).
  const q = query.toLowerCase();
  if (!q) return all;
  const nameStart: FileRef[] = [];
  const pathStart: FileRef[] = [];
  const contains: FileRef[] = [];
  for (const f of all) {
    const name = f.name.toLowerCase();
    const path = f.path.toLowerCase();
    if (name.startsWith(q)) nameStart.push(f);
    else if (path.startsWith(q)) pathStart.push(f);
    else if (path.includes(q)) contains.push(f);
  }
  return [...nameStart, ...pathStart, ...contains];
}

type PendingAttachment = {
  id: string;
  file: File;
  mimeType?: string;
  name: string;
  src?: string;
};

function createAttachmentId(file: File): string {
  return `${file.name}-${file.lastModified}-${
    globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  }`;
}

function revokeAttachmentUrl(attachment: PendingAttachment) {
  if (attachment.src?.startsWith("blob:")) URL.revokeObjectURL(attachment.src);
}

function revokeAttachmentUrls(items: readonly PendingAttachment[]) {
  items.forEach(revokeAttachmentUrl);
}

// ── Auto-chip: typed (or pasted) text that NAMES a real skill/workspace
// entry becomes the same chip the menus insert, so a command pasted from a
// template shows up as colored tags without any menu clicking.
//
// A token only "completes" once a space/newline follows it — the caret may
// still be inside a half-typed command while the suggestion menu is open,
// and the menu must stay in control of that range. `end` INCLUDES the
// boundary character, which is re-inserted after the chip so the caret stays
// where the user left it (right after the space they typed).
type InlineTokenMatch = {
  start: number;
  end: number;
  token: ComposerToken;
  tokenText: string;
  trailing: string;
};

function findCompleteInlineToken(
  text: string,
  /** Last char of the previous TEXT segment; null = no segment or a chip. */
  prevTail: string | null,
  skills: readonly SkillInfo[],
  files: readonly FileRef[],
): InlineTokenMatch | null {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "/" && ch !== "@") continue;
    // word-boundary trigger (the hook's menus open under the same rule); a
    // segment right after a chip counts as a boundary too.
    if (i > 0 && !isSpace(text[i - 1])) continue;
    if (i === 0 && prevTail != null && !isSpace(prevTail)) continue;

    if (ch === "/") {
      const m = SKILL_NAME_RE.exec(text.slice(i + 1));
      if (!m) continue;
      const skill = resolveSkill(skills, m[1]);
      if (!skill) continue;
      const next = i + 1 + m[1].length;
      const after = text[next];
      if (after == null || !isSpace(after)) continue;
      return {
        start: i,
        end: next + 1,
        token: skill,
        tokenText: `/${skill.name}`,
        trailing: after,
      };
    }

    const candidate = text.slice(i + 1).split(/[@\n]/)[0];
    const res = resolveFileRef(files, candidate);
    if (!res) continue;
    const next = i + 1 + res.end;
    if (next >= text.length) continue; // end of text: user may still be typing
    const after = text[next];
    if (!isSpace(after)) continue;
    const file = res.file;
    return {
      start: i,
      end: next + 1,
      token: file,
      tokenText: `@${file.path}${file.isDir ? "/" : ""}`,
      trailing: after,
    };
  }
  return null;
}

export interface ChatComposerProps {
  className?: string;
  placeholder?: string;
  /** Composer lifecycle, driven by the chat run. */
  status: ChatStatus;
  /** Prefill the textarea (suggestion / ?prompt= link / edit); re-applies when the text changes. */
  prefill?: string | null;
  /** Bumped with every prefill request so the SAME text re-applies (edit clicked again after a send). */
  prefillSeq?: number;
  disabled?: boolean;
  onSubmit: (text: string, files: File[]) => void;
  onStop: () => void;
}

export function ChatComposer({
  className,
  placeholder = chatStrings.composer.placeholder,
  prefill = null,
  prefillSeq = 0,
  disabled = false,
  status,
  onSubmit,
  onStop,
}: ChatComposerProps) {
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [value, setValue] = useState("");
  const [isFileDragging, setIsFileDragging] = useState(false);
  // "自动授权" toggle: persisted per browser (localStorage), hydrated after
  // mount (SSR-safe) and shared with the chat hook via the same store.
  const [autoApprove, setAutoApproveState] = useState(false);
  useEffect(() => {
    setAutoApproveState(getAutoApprove());
  }, []);
  const toggleAutoApprove = useCallback(() => {
    setAutoApproveState((prev) => {
      setAutoApprove(!prev);
      return !prev;
    });
  }, []);
  // Model picker: the selected model id rides along with every run — the chat
  // hook reads the same store at send time (see lib/model-choice). Hydrated
  // after mount (SSR-safe), like the auto-approve toggle.
  const [model, setModel] = useState(CHAT_MODELS[0]?.id ?? "");
  useEffect(() => {
    setModel(getModelChoice());
  }, []);
  const changeModel = useCallback((id: string) => {
    setModel(id);
    setModelChoice(id);
  }, []);
  // Thinking picker: "off" or an effort level. Rides along with every run
  // (the chat hook reads the same store at send time, see lib/thinking-choice).
  // Hydrated after mount (SSR-safe), like the model picker.
  const [thinking, setThinking] = useState<ThinkingMode>("medium");
  useEffect(() => {
    setThinking(getThinkingMode());
  }, []);
  const changeThinking = useCallback((mode: ThinkingMode) => {
    setThinking(mode);
    setThinkingMode(mode);
  }, []);
  // Slash menus: `/` = skills, `@` = workspace files. Fetched lists + the
  // token-field state that tracks the active trigger, query, and inserts chips.
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [files, setFiles] = useState<FileRef[]>([]);
  // allowsSpaces: workspace folder names contain spaces — without it the @
  // menu would close at the first space and such paths could never be picked.
  const tokens = usePromptInputTokens<ComposerToken>({triggers: ["/", "@"], allowsSpaces: true});
  const tokensRef = useRef(tokens);
  tokensRef.current = tokens;
  const skillsRef = useRef<SkillInfo[]>([]);
  useEffect(() => {
    skillsRef.current = skills;
  }, [skills]);
  const filesRef = useRef<FileRef[]>([]);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  // Uncapped entry list for @ref resolution (the menu state above is sliced
  // to 500 — deep paths must still resolve to chips).
  const filesAllRef = useRef<FileRef[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The token field's contenteditable node — re-focused when a run settles
  // (the input is disabled for the whole run, so it drops focus on send).
  const tokenInputRef = useRef<HTMLDivElement>(null);
  const lastPrefillText = useRef<string>("");
  const lastPrefillSeq = useRef(-1);
  // dragenter/dragleave fire per child element; a counter keeps the overlay
  // from flickering while the pointer moves inside the composer.
  const dragDepthRef = useRef(0);
  const skillsInFlightRef = useRef(false);
  const filesInFlightRef = useRef(false);
  const prevStatusRef = useRef<ChatStatus>(status);

  const loadSkills = useCallback(async () => {
    if (skillsInFlightRef.current) return;
    skillsInFlightRef.current = true;
    try {
      // Shared (marketplace) skills are not invocable until installed — the
      // `/` menu only lists what the user can actually run.
      setSkills((await skillsApi.list()).filter((s) => s.source !== "shared"));
    } catch {
      // backend offline or no skills: the menu simply stays closed
    } finally {
      skillsInFlightRef.current = false;
    }
  }, []);

  const loadFiles = useCallback(async () => {
    if (filesInFlightRef.current) return;
    filesInFlightRef.current = true;
    try {
      // depth=8 is the backend's max — the default (4) hid deeply nested files
      const tree = await workspaceApi.tree(8);
      const entries = flattenEntries(tree);
      filesAllRef.current = entries;
      // publish for the user-message bubble (resolves @refs whose directory
      // names contain spaces)
      setWorkspaceEntries(entries);
      // cap the candidate pool; the menu shows at most MAX_MENU_ITEMS anyway
      setFiles(entries.slice(0, 500));
    } catch {
      // backend offline or empty workspace: the @ menu simply stays closed
    } finally {
      filesInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadSkills();
    void loadFiles();
  }, [loadSkills, loadFiles]);

  // The agent may have created a new skill or file during a run — refresh
  // both lists once the run settles back to ready.
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (status === "ready" && (prev === "submitted" || prev === "streaming")) {
      void loadSkills();
      void loadFiles();
      // The input is disabled for the whole run (PromptInput `lockInputOnRun`),
      // so the browser dropped its focus the moment the message was sent —
      // and nothing hands it back afterwards. Restore it when the run
      // settles (complete / stop / error all land on `ready`), but only when
      // focus is currently stranded on <body>: if the user moved on to
      // another control in the meantime, don't steal it.
      if (document.activeElement === document.body) {
        tokenInputRef.current?.focus();
      }
    }
  }, [status, loadSkills, loadFiles]);

  // The workspace panel polls itself and refreshes on every mutation — mirror
  // those changes so the @ menu never lags behind the tree the user sees.
  useEffect(() => {
    const onWsChanged = () => void loadFiles();
    window.addEventListener(WORKSPACE_TREE_CHANGED_EVENT, onWsChanged);
    return () => window.removeEventListener(WORKSPACE_TREE_CHANGED_EVENT, onWsChanged);
  }, [loadFiles]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Suggestion / shared-link prefill (re-applies when the text changes).
  // A skill command (market card click → `/name `) is rendered as the same
  // chip the `/` menu inserts — not as plain text.
  const applyPrefill = useCallback((text: string, skillList: SkillInfo[]) => {
    const m = SKILL_PREFILL_RE.exec(text);
    // Case-insensitive (a skill name keeps its original case, e.g. `答OA`);
    // same resolver the `/` menu, inline typing and paste all use.
    const skill = m ? resolveSkill(skillList, m[1]) : undefined;
    if (skill) {
      tokensRef.current.setValue(
        new TokenFieldValue<ComposerToken>([
          {type: "token", text: `/${skill.name}`, value: skill},
          {type: "text", text: " "},
        ]),
      );
      setValue(`/${skill.name} `);
      return;
    }
    setValue(text);
    // The field is a token field — external text has to be synced into it.
    tokensRef.current.setValue(new TokenFieldValue<ComposerToken>([{type: "text", text: text}]));
  }, []);

  useEffect(() => {
    // A prefill re-applies when its TEXT changes, or when the same text is
    // requested again under a NEW seq (the edit button clicked twice on the
    // same message — the field was cleared by the intervening send).
    if (prefill == null) return;
    if (prefill === lastPrefillText.current && prefillSeq === lastPrefillSeq.current) return;
    lastPrefillText.current = prefill;
    lastPrefillSeq.current = prefillSeq;
    applyPrefill(prefill, skillsRef.current);
  }, [prefill, prefillSeq, applyPrefill]);

  // The skill list loads async: when a skill-command prefill was applied as
  // plain text before the list arrived, upgrade it to a chip once skills are
  // known — only while the field still holds exactly the prefill text.
  useEffect(() => {
    const pending = lastPrefillText.current;
    if (!pending || pending !== value || !SKILL_PREFILL_RE.test(pending) || !skills.length) return;
    applyPrefill(pending, skills);
  }, [skills, value, applyPrefill]);

  // Unmount: revoke the object URLs created for the attachment previews.
  useEffect(
    () => () => {
      revokeAttachmentUrls(attachmentsRef.current);
    },
    [],
  );

  const isGenerating = status === "submitted" || status === "streaming";
  const canSend = (Boolean(value.trim() || attachments.length) && status === "ready") || isGenerating;
  const sendLabel = isGenerating ? chatStrings.composer.stop : chatStrings.composer.send;

  // ── Slash menus: `/` = skills, `@` = workspace files ────────────────────
  // `tokens.isOpen` = caret sits inside an active trigger; the hook closes it
  // once a space/newline is typed or Escape is pressed. Arrow/Enter/Tab are
  // handled by PromptInput.Tokens (Autocomplete) on the field itself.
  const skillItems = tokens.trigger === "/" ? filterSkills(skills, tokens.query) : [];
  const fileItems = tokens.trigger === "@" ? filterFiles(files, tokens.query) : [];
  const menuOpen = tokens.isOpen && (skillItems.length > 0 || fileItems.length > 0);

  const insertSkill = useCallback((skill: SkillInfo) => {
    // Token text keeps the leading `/` so the serialized message still starts
    // with `/<name>` (the backend parses that); the hook appends a trailing
    // space, so the next keystroke becomes the skill's argument.
    tokensRef.current.insertToken(`/${skill.name}`, {value: skill});
  }, []);

  const insertFile = useCallback((file: FileRef) => {
    // Serialized as `@<relpath>`; folders keep a trailing `/`. The backend
    // inlines a file's content, or a folder's file listing, into the prompt.
    const tokenText = `@${file.path}${file.isDir ? "/" : ""}`;
    const t = tokensRef.current;
    if (t.isOpen && t.trigger === "@") {
      // Menu selection: replace the active `@query` with the chip.
      t.insertToken(tokenText, {value: file});
      return;
    }
    // Drag & drop (no active trigger): place the chip at the current caret.
    const pos = t.value.caretPosition;
    t.setValue((prev) =>
      prev.replaceRangeWithSegments(
        pos,
        pos,
        [
          {type: "token", text: tokenText, value: file},
          {type: "text", text: " "},
        ],
        false,
      ),
    );
  }, []);

  // Paste `/skill @path …` (a command copied from a template, for instance)
  // AS chips — not raw text. A paste without any recognizable token still
  // goes through the native path untouched.
  const handleTokenPaste = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    const parsed = tokenizePlainText(text, skillsRef.current, filesAllRef.current, true);
    if (!parsed.some((s) => s.type === "token")) return;
    event.preventDefault();
    const t = tokensRef.current;
    const range = t.value.selectedRange;
    t.setValue(
      t.value.replaceRangeWithSegments(
        range.start,
        range.end,
        parsed.map((s) =>
          s.type === "text"
            ? {type: "text", text: s.text}
            : {type: "token", text: s.text, value: s.value as ComposerToken},
        ),
        false,
      ),
    );
  }, []);

  // Upgrade a "complete" inline command to a chip while the user types it —
  // the token counts as complete once the space/newline that ends it lands
  // (half-typed text keeps the suggestion menu in control; pastes are
  // handled in handleTokenPaste). One token per pass; the resulting value
  // change re-runs this effect for the next one.
  useEffect(() => {
    const t = tokensRef.current;
    const segments = t.value.segments;
    let prevTail: string | null = null;
    for (let s = 0; s < segments.length; s += 1) {
      const seg = segments[s];
      if (seg.type === "token") {
        prevTail = null;
        continue;
      }
      const match = findCompleteInlineToken(seg.text, prevTail, skillsRef.current, filesAllRef.current);
      if (seg.text) prevTail = seg.text[seg.text.length - 1];
      if (!match) continue;
      t.setValue(
        t.value.replaceRangeWithSegments(
          {index: s, offset: match.start},
          {index: s, offset: match.end},
          [
            {type: "token", text: match.tokenText, value: match.token},
            {type: "text", text: match.trailing},
          ],
          false,
        ),
      );
      return;
    }
  }, [value]);

  const handleSubmit = () => {
    if (status !== "ready") return;
    if (!value.trim() && !attachments.length) return;

    const files = attachments.map((a) => a.file);
    onSubmit(value, files);
    revokeAttachmentUrls(attachments);
    setValue("");
    setAttachments([]);
    // Clear the token field itself (a plain "" on the string state alone would
    // leave the chips behind).
    tokensRef.current.setValue(new TokenFieldValue<ComposerToken>([]));
  };

  const handleFilesSelected = (files: File[]) => {
    setAttachments((current) => [
      ...current,
      ...files.map((file) => ({
        id: createAttachmentId(file),
        file,
        mimeType: file.type,
        name: file.name,
        src: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
      })),
    ]);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);

    if (files.length) handleFilesSelected(files);

    event.currentTarget.value = "";
  };

  // ── Drag & drop: OS file attachments + workspace-row @-references ────────
  // Plain text/URL drags must still fall through to the textarea's native
  // drop (inserts at the caret). Tree-row drags carry WORKSPACE_REF_MIME
  // (set by the workspace tree's react-aria DnD) — dropping one inserts an
  // `@path` reference chip instead of an attachment.
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const hasWsRef = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes(WORKSPACE_REF_MIME);

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (isGenerating || disabled) return;
    const files = hasFiles(event);
    if (!files && !hasWsRef(event)) return;
    event.preventDefault();
    if (files) {
      dragDepthRef.current += 1;
      setIsFileDragging(true);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (isGenerating || disabled) return;
    if (!hasFiles(event) && !hasWsRef(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsFileDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (hasWsRef(event)) {
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsFileDragging(false);
      if (isGenerating || disabled) return;
      const path = event.dataTransfer.getData(WORKSPACE_REF_MIME);
      if (!path) return;
      const name = path.split("/").pop() ?? path;
      // isDir from the known list when available (backend resolves the rest).
      const known = files.find((f) => f.path === path);
      insertFile({path, name, isDir: known?.isDir ?? false});
      return;
    }
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsFileDragging(false);
    if (isGenerating || disabled) return;
    const dropped = Array.from(event.dataTransfer.files);
    if (dropped.length) handleFilesSelected(dropped);
  };

  const handleRemoveAttachment = (attachment: ChatAttachmentListItem) => {
    if (!attachment.id) return;

    setAttachments((current) => {
      const removed = current.find((item) => item.id === attachment.id);

      if (removed) revokeAttachmentUrl(removed);

      return current.filter((item) => item.id !== attachment.id);
    });
  };

  return (
    <div className="relative">
      <PromptInput
        className={className}
        status={status}
        value={value}
        size="lg"
        variant="primary"
        isDisabled={disabled}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onStop={onStop}
        onSubmit={handleSubmit}
        onValueChange={setValue}
      >
        <PromptInput.Shell>
          <PromptInput.Content>
            {attachments.length ? (
              <PromptInput.Attachments>
                <ChatAttachmentList
                  attachments={attachments}
                  removeLabel={chatStrings.composer.removeAttachment}
                  onRemove={handleRemoveAttachment}
                />
              </PromptInput.Attachments>
            ) : null}
            {/* display:contents wrapper — layout-neutral, exists only to
                intercept paste (the token field's prop types don't expose
                DOM handlers) and turn pasted commands into chips. */}
            <div className="contents" onPaste={handleTokenPaste}>
            <PromptInput.Tokens>
              <PromptInput.TokenInput
                className="min-h-24"
                placeholder={placeholder}
                ref={tokenInputRef}
                tokens={tokens}
              >
                {/* The default renderer gives every token the same accent
                    color — render per value so /skills and @references stay
                    visually distinct (see .composer-token--* in globals.css). */}
                {(segment) => (
                  <PromptInput.Token
                    className={
                      segment.value && "isDir" in segment.value
                        ? "composer-token--file"
                        : "composer-token--skill"
                    }
                  >
                    {segment.text}
                  </PromptInput.Token>
                )}
              </PromptInput.TokenInput>
              <PromptInput.TokenSuggestions
                className="bg-background border-border shadow-popover rounded-2xl border"
                isOpen={menuOpen}
                tokens={tokens}
              >
                {/* Scroll container lives INSIDE the popover: a height cap on
                    the popover element itself is not honored, so the list must
                    be wrapped to stay bounded (and scrollable). */}
                <div className="max-h-[20rem] overflow-y-auto p-1">
                  <ListBox>
                  {tokens.trigger === "@"
                    ? fileItems.map((file) => (
                        <ListBox.Item
                          key={`file:${file.path}`}
                          id={`file-${file.path}`}
                          textValue={file.path}
                          onAction={() => insertFile(file)}
                        >
                          {file.isDir ? (
                            <FolderIcon className="text-muted mt-0.5 size-4 shrink-0" />
                          ) : (
                            <FileIcon className="text-muted mt-0.5 size-4 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="text-foreground truncate text-sm font-medium">{file.name}</span>
                            <span className="text-muted block truncate font-mono text-xs">
                              {file.path}{file.isDir ? "/" : ""}
                            </span>
                          </span>
                        </ListBox.Item>
                      ))
                    : skillItems.map((skill) => (
                        <ListBox.Item
                          key={`${skill.source}:${skill.name}`}
                          id={`${skill.source}-${skill.name}`}
                          textValue={`/${skill.name}`}
                          onAction={() => insertSkill(skill)}
                        >
                          <MagicWand className="text-primary mt-0.5 size-4 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2">
                              <span className="text-foreground truncate font-mono text-sm font-medium">/{skill.name}</span>
                              {skill.source !== "builtin" ? (
                                <span className="border-primary/30 text-primary shrink-0 rounded-md border px-1 py-px text-[10px] leading-tight">
                                  {chatStrings.composer.skillsMenu.custom}
                                </span>
                              ) : null}
                            </span>
                            <span className="text-muted block truncate text-xs">{skill.description}</span>
                          </span>
                        </ListBox.Item>
                      ))}
                  </ListBox>
                </div>
              </PromptInput.TokenSuggestions>
            </PromptInput.Tokens>
            </div>
          </PromptInput.Content>
          <PromptInput.Toolbar>
            <PromptInput.ToolbarStart>
              <input
                ref={fileInputRef}
                aria-hidden
                multiple
                className="sr-only"
                disabled={isGenerating || disabled}
                tabIndex={-1}
                type="file"
                onChange={handleFileInputChange}
              />
              <PromptInput.Action
                aria-label={chatStrings.composer.attach}
                isDisabled={isGenerating || disabled}
                tooltip={chatStrings.composer.attach}
                onPress={() => fileInputRef.current?.click()}
              >
                <Paperclip className="size-4" />
              </PromptInput.Action>
              {/* Model + thinking pickers share a hover group: the thinking
                  picker reveals right after the model picker on hover. It stays
                  mounted (display:none never unmounts) and reveals while either
                  Select inside the group is open (RAC sets data-open on the
                  Select root only while its popover is up) — group-has covers
                  the model picker, whose dropdown is a portal: moving the
                  pointer onto its items leaves the group's hover, and without
                  this the thinking trigger would vanish mid-interaction. */}
              <div className="group/model flex items-center gap-2">
                <Select
                  aria-label={chatStrings.composer.model}
                  selectedKey={model}
                  onSelectionChange={(key) => changeModel(String(key))}
                  isDisabled={isGenerating || disabled}
                  placeholder="选择模型"
                  variant="secondary"
                >
                  <Select.Trigger className="flex items-center gap-2">
                    <Globe className="size-4 shrink-0" />
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {CHAT_MODELS.map((model) => (
                        <ListBox.Item key={model.id} id={model.id} textValue={model.label}>
                          {model.label}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ))}
                    </ListBox>
                  </Select.Popover>
                </Select>
                <div className="hidden group-hover/model:flex group-has-[[data-open]]/model:flex">
                  <Select
                    aria-label={chatStrings.composer.thinking}
                    selectedKey={thinking}
                    onSelectionChange={(key) => changeThinking(String(key) as ThinkingMode)}
                    isDisabled={isGenerating || disabled}
                    variant="secondary"
                  >
                    <Select.Trigger className="flex items-center gap-2">
                      <Bulb className="size-4 shrink-0" />
                      <Select.Value />
                      <Select.Indicator />
                    </Select.Trigger>
                    {/* min-w-64: the trigger is narrow (icon + value); the
                        popover must be wide enough for the option descriptions. */}
                    <Select.Popover className="min-w-64">
                      <ListBox>
                        {CHAT_THINKING_MODES.map((mode) => (
                          <ListBox.Item key={mode.id} id={mode.id} textValue={mode.label}>
                            <span className="min-w-0 flex-1">
                              <span className="block">{mode.label}</span>
                              <span className="text-muted block truncate text-xs">{mode.description}</span>
                            </span>
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        ))}
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </div>
              </div>
              <PromptInput.Action
                aria-label={autoApprove ? chatStrings.composer.autoApproveOn : chatStrings.composer.autoApprove}
                // Red while ON: auto-approve lets side-effect commands run
                // unattended — the color is the standing warning to the user.
                className={autoApprove ? "text-danger" : undefined}
                tooltip={autoApprove ? chatStrings.composer.autoApproveOn : chatStrings.composer.autoApprove}
                onPress={toggleAutoApprove}
              >
                {autoApprove ? <ShieldCheck className="size-4" /> : <Shield className="size-4" />}
              </PromptInput.Action>
            </PromptInput.ToolbarStart>
            <PromptInput.ToolbarEnd>
              <PromptInput.Send aria-label={sendLabel} isDisabled={!canSend} />
            </PromptInput.ToolbarEnd>
          </PromptInput.Toolbar>
        </PromptInput.Shell>
        <PromptInput.Footer>{chatStrings.disclaimer}</PromptInput.Footer>
      </PromptInput>
      {isFileDragging && (
        <div className="border-primary/60 bg-background/80 pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl border-2 border-dashed backdrop-blur-[1px]">
          <span className="text-primary text-sm font-medium">{chatStrings.composer.dropFiles}</span>
        </div>
      )}
    </div>
  );
}
