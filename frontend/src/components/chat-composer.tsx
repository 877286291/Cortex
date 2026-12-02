"use client";

import type {ChatAttachmentListItem} from "./chat-attachment-list";
import type {ChatStatus} from "@heroui-pro/react";
import type {ChangeEvent} from "react";

import {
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
import {useCallback, useEffect, useRef, useState, type DragEvent} from "react";

import {CHAT_MODELS} from "../data/chat";
import {chatStrings} from "../i18n/strings";
import {getAutoApprove, setAutoApprove} from "../lib/auto-approve";
import {
  WORKSPACE_REF_MIME,
  WORKSPACE_TREE_CHANGED_EVENT,
  skillsApi,
  workspaceApi,
  type SkillInfo,
  type WorkspaceTreeNode,
} from "../lib/api";

import {ChatAttachmentList} from "./chat-attachment-list";

const MAX_SKILL_MENU_ITEMS = 8;

/** A prefill that is exactly a skill command (market card: `/name `). */
const SKILL_PREFILL_RE = /^\/([a-z0-9][a-z0-9-]{0,63})\s*$/i;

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

/** One referenceable workspace entry — a file OR a folder (the `@` menu). */
type FileRef = {path: string; name: string; isDir: boolean};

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

/** Flatten the workspace tree into referenceable entries (files AND folders). */
function flattenEntries(nodes: WorkspaceTreeNode[], prefix = ""): FileRef[] {
  const out: FileRef[] = [];
  for (const n of nodes) {
    const path = prefix ? `${prefix}/${n.name}` : n.name;
    if (n.type === "dir") {
      out.push({path, name: n.name, isDir: true});
      if (n.children) out.push(...flattenEntries(n.children, path));
    } else {
      out.push({path, name: n.name, isDir: false});
    }
  }
  return out;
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

export interface ChatComposerProps {
  className?: string;
  modelId?: string;
  placeholder?: string;
  /** Composer lifecycle, driven by the chat run. */
  status: ChatStatus;
  /** Prefill the textarea (suggestion / ?prompt= link); re-applies when the text changes. */
  prefill?: string | null;
  disabled?: boolean;
  onSubmit: (text: string, files: File[]) => void;
  onStop: () => void;
}

export function ChatComposer({
  className,
  modelId = CHAT_MODELS[0]?.id ?? "cortex",
  placeholder = chatStrings.composer.placeholder,
  prefill = null,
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
  // Slash menus: `/` = skills, `@` = workspace files. Fetched lists + the
  // token-field state that tracks the active trigger, query, and inserts chips.
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [files, setFiles] = useState<FileRef[]>([]);
  const tokens = usePromptInputTokens<ComposerToken>({triggers: ["/", "@"]});
  const tokensRef = useRef(tokens);
  tokensRef.current = tokens;
  const skillsRef = useRef<SkillInfo[]>([]);
  useEffect(() => {
    skillsRef.current = skills;
  }, [skills]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPrefillText = useRef<string>("");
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
      setSkills(await skillsApi.list());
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
      // cap the candidate pool; the menu shows at most MAX_MENU_ITEMS anyway
      setFiles(flattenEntries(tree).slice(0, 500));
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
    }
  }, [status, loadSkills, loadFiles]);

  // The workspace panel polls itself and refreshes on every mutation — mirror
  // those changes so the @ menu never lags behind the tree the user sees.
  useEffect(() => {
    const onWsChanged = () => void loadFiles();
    window.addEventListener(WORKSPACE_TREE_CHANGED_EVENT, onWsChanged);
    return () => window.removeEventListener(WORKSPACE_TREE_CHANGED_EVENT, onWsChanged);
  }, [loadFiles]);

  const clearTimers = useCallback(() => {
    // kept for API symmetry with the old mock; nothing to clear now
  }, []);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Suggestion / shared-link prefill (re-applies when the text changes).
  // A skill command (market card click → `/name `) is rendered as the same
  // chip the `/` menu inserts — not as plain text.
  const applyPrefill = useCallback((text: string, skillList: SkillInfo[]) => {
    const m = SKILL_PREFILL_RE.exec(text);
    const skill = m ? skillList.find((s) => s.name === m[1].toLowerCase()) : undefined;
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
    if (prefill == null || prefill === lastPrefillText.current) return;
    lastPrefillText.current = prefill;
    applyPrefill(prefill, skillsRef.current);
  }, [prefill, applyPrefill]);

  // The skill list loads async: when a skill-command prefill was applied as
  // plain text before the list arrived, upgrade it to a chip once skills are
  // known — only while the field still holds exactly the prefill text.
  useEffect(() => {
    const pending = lastPrefillText.current;
    if (!pending || pending !== value || !SKILL_PREFILL_RE.test(pending) || !skills.length) return;
    applyPrefill(pending, skills);
  }, [skills, value, applyPrefill]);

  useEffect(() => {
    return () => {
      clearTimers();
      revokeAttachmentUrls(attachmentsRef.current);
    };
  }, [clearTimers]);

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
            <PromptInput.Tokens>
              <PromptInput.TokenInput
                className="min-h-24"
                placeholder={placeholder}
                tokens={tokens}
              />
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
              <Select
                aria-label={chatStrings.composer.model}
                defaultValue={modelId}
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
