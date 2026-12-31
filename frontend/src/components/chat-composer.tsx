"use client";

import type {ChatAttachmentListItem} from "./chat-attachment-list";
import type {ChatStatus} from "@heroui-pro/react";
import type {ChangeEvent, ReactNode} from "react";

import {
  Bulb,
  File as FileIcon,
  Folder as FolderIcon,
  Globe,
  Gear,
  Layers,
  MagicWand,
  Paperclip,
  Shield,
  ShieldCheck,
} from "@gravity-ui/icons";
import {ListBox, Select} from "@heroui/react";
import {PromptInput, TokenFieldValue, usePromptInputTokens} from "@heroui-pro/react";
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent} from "react";

import {CHAT_THINKING_MODES, type ThinkingMode} from "../data/chat";
import {chatStrings} from "../i18n/strings";
import {usePathname} from "next/navigation";
import {accessNames, projectAt, projectsApi, type Project} from "../lib/projects";
import {getWebSearch, setWebSearch} from "../lib/web-search";
import {getAutoApprove, setAutoApprove} from "../lib/auto-approve";
import type {TaskOptions} from "../lib/tasks";
import {TaskSettings} from "./task-settings";
import {ModelManager} from "./model-manager";
import {allowedEfforts, efforts, saveEffort, type Effort, getModelChoice, loadModels, modelName, profileFor, setModelChoice} from "../lib/model-choice";
import {getThinkingMode, setThinkingMode} from "../lib/thinking-choice";
import {
  WORKSPACE_REF_MIME,
  WORKSPACE_TREE_CHANGED_EVENT,
  skillsApi,
  type SkillInfo,
} from "../lib/api";
import {
  isSpace,
  resolveFileRef,
  resolveSkill,
  useWorkspaceEntries,
  tokenizePlainText,
  type FileRef,
} from "../lib/workspace-refs";

import {ChatAttachmentList} from "./chat-attachment-list";

const MAX_SKILL_MENU_ITEMS = 8;

const PREFERENCE_CHANGED = "cortex:composer-preference";
function subscribePreferences(refresh: () => void) {
  window.addEventListener(PREFERENCE_CHANGED, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(PREFERENCE_CHANGED, refresh);
    window.removeEventListener("storage", refresh);
  };
}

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
  /** Only the new-chat page provides a starter menu. */
  starters?: ReactNode;
  placeholder?: string;
  /** Composer lifecycle, driven by the chat run. */
  status: ChatStatus;
  /** Prefill the textarea (suggestion / ?prompt= link / edit); re-applies when the text changes. */
  prefill?: string | null;
  /** Bumped with every prefill request so the SAME text re-applies (edit clicked again after a send). */
  prefillSeq?: number;
  disabled?: boolean;
  onSubmit: (text: string, files: File[], options?: TaskOptions) => void;
  onStop: () => void;
}

const NO_SKILLS: SkillInfo[] = [];

export function ChatComposer({
  className,
  starters,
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
  const path = usePathname();
  const projectId = projectAt(path);
  const [project, setProject] = useState<Project>();
  useEffect(() => {
    if (!projectId) return;
    let active = true;
    projectsApi.get(projectId).then(item => {
      if (active) setProject(item);
    }).catch(() => {});
    return () => { active = false; };
  }, [projectId, path]);
  const policy = project?.id === projectId ? project?.settings : undefined;
  const restrict = policy && policy.access !== "standard";
  const webSearch = useSyncExternalStore(subscribePreferences, getWebSearch, () => true);
  const autoApprove = useSyncExternalStore(subscribePreferences, getAutoApprove, () => false);
  const toggleAutoApprove = useCallback(() => {
    setAutoApprove(!getAutoApprove());
    window.dispatchEvent(new Event(PREFERENCE_CHANGED));
  }, []);
  // Model picker: the selected model id rides along with every run — the chat
  // hook reads the same store at send time (see lib/model-choice). Hydrated
  // after mount (SSR-safe), like the auto-approve toggle.
  const [taskSettings, setTaskSettings] = useState(false);
  const [options, setOptions] = useState<TaskOptions>({});
  const [managing, setManaging] = useState(false);
  const [models, setModels] = useState<readonly string[]>([]);
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void loadModels(controller.signal).then((choices) => {
      if (controller.signal.aborted) return;
      setModels(choices);
      setModel(getModelChoice() ?? null);
    });
    return () => controller.abort();
  }, []);
  const changeModel = useCallback((id: string) => {
    setModel(id);
    setModelChoice(id);
  }, []);
  // Thinking picker: "off" or an effort level. Rides along with every run
  // (the chat hook reads the same store at send time, see lib/thinking-choice).
  // Hydrated after mount (SSR-safe), like the model picker.
  const preference = useSyncExternalStore<ThinkingMode>(subscribePreferences, getThinkingMode, () => "auto");
  const profile = profileFor(policy?.model || model || "");
  const [updatingEffort, setUpdatingEffort] = useState(false);
  const modes = profile ? allowedEfforts(profile.options).map(id => ({
    id, label: efforts[id], description: "",
  })) : CHAT_THINKING_MODES;
  const pinnedThinking = policy?.thinking && modes.some(mode => mode.id === policy.thinking) ? policy.thinking : null;
  const thinking = pinnedThinking || (profile ? profile.options?.thinking || "provider" : preference);
  async function updateEffort(mode: Effort) {
    if (!profile) return;
    setUpdatingEffort(true);
    try {
      await saveEffort(profile.id, mode);
      setModels(list => [...list]);
    } catch {
      window.alert("思考力度保存失败，请重试");
    } finally {
      setUpdatingEffort(false);
    }
  }
  const changeThinking = useCallback((mode: ThinkingMode) => {
    setThinkingMode(mode);
    window.dispatchEvent(new Event(PREFERENCE_CHANGED));
  }, []);
  // Slash menus: `/` = skills, `@` = workspace files. Fetched lists + the
  // token-field state that tracks the active trigger, query, and inserts chips.
  const [availableSkills, setSkills] = useState<SkillInfo[]>([]);
  const skills = useMemo(() => {
    if (projectId && !policy) return NO_SKILLS;
    if (policy && (!policy.skills || policy.access === "files" || policy.access === "readonly")) return NO_SKILLS;
    const grants = policy?.skillGrants;
    return grants ? availableSkills.filter(s => grants[s.source + ":" + s.name]) : availableSkills;
  }, [policy, projectId, availableSkills]);
  const {entries, refresh: loadFiles} = useWorkspaceEntries();
  const files = entries.slice(0, 500);
  // allowsSpaces: workspace folder names contain spaces — without it the @
  // menu would close at the first space and such paths could never be picked.
  const tokens = usePromptInputTokens<ComposerToken>({triggers: ["/", "@"], allowsSpaces: true});
  const tokensRef = useRef(tokens);
  useLayoutEffect(() => {
    tokensRef.current = tokens;
  }, [tokens]);
  const skillsRef = useRef<SkillInfo[]>([]);
  useEffect(() => {
    skillsRef.current = skills;
  }, [skills]);
  // Uncapped entry list for @ref resolution (the menu state above is sliced
  // to 500 — deep paths must still resolve to chips).
  const filesAllRef = useRef(entries);
  useLayoutEffect(() => {
    filesAllRef.current = entries;
  }, [entries]);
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
  const prevStatusRef = useRef<ChatStatus>(status);

  const loadSkills = useCallback(() => {
    if (skillsInFlightRef.current) return;
    skillsInFlightRef.current = true;
    // Shared skills are not invocable until installed.
    void skillsApi.list()
      .then((available) => setSkills(available.filter((s) => s.source !== "shared")))
      .catch(() => undefined)
      .finally(() => {skillsInFlightRef.current = false;});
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
    if (prefillSeq > 0) {
      const frame = requestAnimationFrame(() => tokenInputRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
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

  const canSearch = policy?.access !== "files" && profile?.options?.tools !== false;
  const searchOn = canSearch && webSearch;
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

  const openPicker = (trigger: "/" | "@") => {
    const field = tokensRef.current;
    const pos = field.value.caretPosition;
    // Insert at the caret just as if the trigger had been typed. Preserve
    // existing text, attachments and structured tokens in the draft.
    field.setValue((prev) =>
      prev.replaceRangeWithSegments(pos, pos, [{type: "text", text: value ? ` ${trigger}` : trigger}], false),
    );
    tokenInputRef.current?.focus();
  };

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
    onSubmit(value, files, options);
    setOptions({});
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

  // Some clipboards include a text path alongside the files. Handle files
  // before the token editor can insert that text into the draft.
  const handleFilePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const pasted = Array.from(event.clipboardData.files);
    if (!pasted.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isGenerating && !disabled) handleFilesSelected(pasted);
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
      {taskSettings && <TaskSettings thread={projectId ? path.slice(1) : ""} value={options}
        close={() => setTaskSettings(false)} save={next => {setOptions(next); setTaskSettings(false);}} />}
      {(options.budget || options.learning === false) && <button type="button" className="text-accent mb-2 text-xs" onClick={() => setTaskSettings(true)}>
        下次发送{options.budget ? " · 已设置预算" : ""}{options.learning === false ? " · 不使用任务经验" : ""}
      </button>}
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
        <PromptInput.Shell className="cortex-composer">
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
            <div className="contents" onPasteCapture={handleFilePaste} onPaste={handleTokenPaste}>
            <PromptInput.Tokens>
              <PromptInput.TokenInput
                className={starters ? "min-h-20" : "min-h-14"}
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
                aria-label={tokens.trigger === "@" ? "引用文件" : "调用技能"}
                isOpen={menuOpen}
                tokens={tokens}
              >
                {/* Scroll container lives INSIDE the popover: a height cap on
                    the popover element itself is not honored, so the list must
                    be wrapped to stay bounded (and scrollable). */}
                <div className="max-h-[20rem] overflow-y-auto p-1">
                  <ListBox aria-label={tokens.trigger === "@" ? "工作区文件" : "技能"}>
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
          <PromptInput.Toolbar className="@container">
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
                <Paperclip className="size-5" />
              </PromptInput.Action>
              <div className="flex min-w-0 items-center gap-1">
                <Select
                  aria-label={chatStrings.composer.model}
                  selectedKey={policy?.model || model}
                  onSelectionChange={(key) => key === "__manage__" ? setManaging(true) : changeModel(String(key))}
                  isDisabled={isGenerating || disabled || !models.length || !!policy?.model}
                  placeholder="默认模型"
                  variant="secondary"
                >
                  <Select.Trigger className="flex items-center gap-2 @max-[32rem]:size-10 @max-[32rem]:justify-center @max-[32rem]:p-0">
                    <Layers className="hidden size-4 shrink-0 @max-[32rem]:block" />
                    {!starters && <Layers aria-hidden className="text-accent size-4 shrink-0 @max-[32rem]:hidden" />}
                    <Select.Value className="max-w-40 truncate @max-[32rem]:hidden" />
                    <Select.Indicator className="@max-[32rem]:hidden" />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {models.map((model) => (
                        <ListBox.Item key={model} id={model} textValue={modelName(model)}>
                          <span className="max-w-56 truncate">{modelName(model)}</span>
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ))}
                      <ListBox.Item id="__manage__" textValue="管理模型" className="text-accent">
                        管理模型
                      </ListBox.Item>
                    </ListBox>
                  </Select.Popover>
                </Select>
                {managing && <ModelManager models={models} current={model} close={() => setManaging(false)}
                  refresh={(list, id) => { setModels(list); changeModel(id); }} />}
                <div className="flex">
                  <Select
                    aria-label={chatStrings.composer.thinking}
                    selectedKey={thinking}
                    onSelectionChange={(key) => profile ? void updateEffort(String(key) as Effort) : changeThinking(String(key) as ThinkingMode)}
                    isDisabled={isGenerating || disabled || !!pinnedThinking || modes.length === 1 || updatingEffort}
                    variant="secondary"
                  >
                    <Select.Trigger className="flex items-center gap-2 @max-[32rem]:size-10 @max-[32rem]:justify-center @max-[32rem]:p-0">
                      <Bulb className="size-4 shrink-0" />
                      <Select.Value className="@max-[32rem]:hidden">
                        思考 · {modes.find((mode) => mode.id === thinking)?.label}
                      </Select.Value>
                      {modes.length > 1 && <Select.Indicator className="@max-[32rem]:hidden" />}
                    </Select.Trigger>
                    <Select.Popover className={profile ? "min-w-36" : "min-w-64"}>
                      <ListBox>
                        {modes.map((mode) => (
                          <ListBox.Item key={mode.id} id={mode.id} textValue={mode.label}>
                            <span className="min-w-0 flex-1">
                              <span className="block">{mode.label}</span>
                              {mode.description && <span className="text-muted block truncate text-xs">{mode.description}</span>}
                            </span>
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        ))}
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </div>
              </div>
              <button
                type="button"
                aria-label={chatStrings.composer.webSearch}
                aria-pressed={searchOn}
                title={!canSearch ? "当前项目或模型不支持联网搜索" : searchOn ? "关闭联网搜索" : "开启联网搜索"}
                disabled={!canSearch || disabled || isGenerating}
                className="flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-sm text-muted transition-colors hover:bg-default focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 aria-pressed:bg-blue-500/10 aria-pressed:text-blue-700 dark:aria-pressed:text-blue-300 @max-[36rem]:w-9 @max-[36rem]:px-0"
                onClick={() => {
                  setWebSearch(!webSearch);
                  window.dispatchEvent(new Event(PREFERENCE_CHANGED));
                }}
              >
                <Globe aria-hidden className="size-4" />
                <span className="@max-[36rem]:hidden">{chatStrings.composer.webSearch}</span>
              </button>
              <PromptInput.Action aria-label="任务设置" tooltip="任务设置" onPress={() => setTaskSettings(true)}>
                <Gear className="size-4" />
              </PromptInput.Action>
              {restrict ? <span className="text-muted min-w-0 text-xs leading-tight" title={accessNames[policy.access]}>{accessNames[policy.access]}</span> : <PromptInput.Action
                aria-label={autoApprove ? chatStrings.composer.autoApproveOn : chatStrings.composer.autoApprove}
                // Red while ON: auto-approve lets side-effect commands run
                // unattended — the color is the standing warning to the user.
                className={autoApprove ? "text-danger" : undefined}
                tooltip={autoApprove ? chatStrings.composer.autoApproveOn : chatStrings.composer.autoApprove}
                onPress={toggleAutoApprove}
              >
                {autoApprove ? <ShieldCheck className="size-4" /> : <Shield className="size-4" />}
              </PromptInput.Action>}
            </PromptInput.ToolbarStart>
            <PromptInput.ToolbarEnd>
              <PromptInput.Send className="cortex-send" aria-label={sendLabel} isDisabled={!canSend} />
            </PromptInput.ToolbarEnd>
          </PromptInput.Toolbar>
        </PromptInput.Shell>
        {!starters && <PromptInput.Footer>{chatStrings.disclaimer}</PromptInput.Footer>}
      </PromptInput>
      {starters && (
        <div className="mt-4 flex flex-wrap justify-center gap-1 @lg:gap-4">
          {starters}
          <button type="button" className="cortex-shortcut" onClick={() => openPicker("/")}>
            <span aria-hidden className="cortex-key">/</span>调用技能
          </button>
          <button type="button" className="cortex-shortcut" onClick={() => openPicker("@")}>
            <span aria-hidden className="cortex-key">@</span>引用文件
          </button>
        </div>
      )}
      {isFileDragging && (
        <div className="border-primary/60 bg-background/80 pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl border-2 border-dashed backdrop-blur-[1px]">
          <span className="text-primary text-sm font-medium">{chatStrings.composer.dropFiles}</span>
        </div>
      )}
    </div>
  );
}
