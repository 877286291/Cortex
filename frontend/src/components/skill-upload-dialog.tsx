"use client";

import {ArrowUpFromLine, FileText, FolderArrowUp} from "@gravity-ui/icons";
import {Button, Input, Label, ListBox, Modal, Select, TextArea} from "@heroui/react";
import {useRef, useState} from "react";

import {
  SKILL_CATEGORIES,
  isKnownCategory,
  skillMeta,
  type SkillCategory,
} from "../data/skills";
import {skillsApi, type SkillInfo} from "../lib/api";

// ── SKILL.md parsing (frontend mirror of backend/cortex/skills.py) ────────

/** Same as the backend `NAME_RE` — Chinese / letters (case kept) / digits / hyphens. */
const NAME_RE = /^[一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63}$/;
const MAX_FILE_BYTES = 256 * 1024;

interface Frontmatter {
  /** `name:` value (lowercased), null when missing. */
  name: string | null;
  description: string;
  /** `category:` id (lowercased), null when missing/invalid. */
  category: string | null;
  /** Content after the closing `---` (the whole file when no frontmatter). */
  body: string;
  hasFrontmatter: boolean;
}

function parseFrontmatter(text: string): Frontmatter {
  const t = (text || "").trim();
  const lines = t.split("\n");
  if (!t.startsWith("---")) {
    return {name: null, description: "", category: null, body: t, hasFrontmatter: false};
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    // Unclosed frontmatter — treat the file as plain markdown.
    return {name: null, description: "", category: null, body: t, hasFrontmatter: false};
  }
  let name: string | null = null;
  let description = "";
  let category: string | null = null;
  for (let i = 1; i < end; i++) {
    const idx = lines[i].indexOf(":");
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim();
    const v = lines[i].slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (k === "name") name = v; // case is preserved (matches the backend)
    else if (k === "description") description = v.slice(0, 200);
    else if (k === "category" && /^[a-z0-9-]{1,32}$/.test(v.toLowerCase())) category = v.toLowerCase();
  }
  return {
    name,
    description,
    category,
    body: lines.slice(end + 1).join("\n").trim(),
    hasFrontmatter: true,
  };
}

/** Set (or insert) one frontmatter key, keeping the block closed by `end`. */
function setMetaLine(lines: string[], end: number, key: string, value: string): void {
  const re = new RegExp(`^${key}\\s*:`, "i");
  for (let i = 1; i < end; i++) {
    if (re.test(lines[i])) {
      lines[i] = `${key}: ${value}`;
      return;
    }
  }
  lines.splice(1, 0, `${key}: ${value}`);
}

/**
 * Ensure the frontmatter carries the (possibly user-edited) name, description
 * and category so the uploaded skill matches what the user saw in the dialog.
 * Inserts a minimal frontmatter block when the file has none.
 */
function normalizeSkillMd(text: string, name: string, description: string, category: string): string {
  const t = (text || "").trim();
  const lines = t.split("\n");
  if (t.startsWith("---")) {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        end = i;
        break;
      }
    }
    if (end > 0) {
      setMetaLine(lines, end, "name", name);
      setMetaLine(lines, end, "description", description);
      setMetaLine(lines, end, "category", category);
      return lines.join("\n");
    }
  }
  return `---\nname: ${name}\ndescription: ${description}\ncategory: ${category}\n---\n\n${t}`;
}

function slugify(s: string): string {
  const slug = (s || "")
    // Keep CJK characters and letter case — both are first-class in names.
    .replace(/[^一-鿿A-Za-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "my-skill";
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ── Analysis ───────────────────────────────────────────────────────────────

interface Selection {
  /** Chosen SKILL.md content, as read from disk. */
  text: string;
  fm: Frontmatter;
  /** Fallback name when the frontmatter has no valid `name:`. */
  fallbackName: string;
  /** Files to upload; the skill file's relPath is normalized to "SKILL.md". */
  entries: {file: File; relPath: string}[];
  /** Summary line, e.g. "my-skill（3 个文件）" / "SKILL.md（12 KB）". */
  label: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function analyzeFile(file: File): Promise<Selection> {
  if (!/\.(md|markdown)$/i.test(file.name)) throw new Error("请选择 SKILL.md 文件");
  if (file.size > MAX_FILE_BYTES) throw new Error("SKILL.md 超过 256KB 上限");
  const text = await file.text();
  const fm = parseFrontmatter(text);
  if (!fm.body) throw new Error("技能正文为空：frontmatter（--- 块）之后需要有内容");
  const stem = file.name.replace(/\.(md|markdown)$/i, "");
  return {
    text,
    fm,
    fallbackName: slugify(stem),
    entries: [{file, relPath: "SKILL.md"}],
    label: `${file.name}（${formatBytes(file.size)}）`,
  };
}

async function analyzeFolder(files: File[]): Promise<Selection> {
  const all = files;
  if (!all.length) throw new Error("所选文件夹为空");
  const first = ((all[0].webkitRelativePath || all[0].name).split("/")[0] || "").trim();
  if (!first) throw new Error("无法识别所选文件夹");

  // Top-level SKILL.md, with a case-insensitive fallback for Windows users.
  let skillIdx = all.findIndex((f) => f.webkitRelativePath === `${first}/SKILL.md`);
  if (skillIdx === -1) {
    const re = new RegExp(`^${escapeRegExp(first)}/([^/]+)$`);
    skillIdx = all.findIndex((f) => {
      const m = re.exec(f.webkitRelativePath || f.name);
      return m?.[1]?.toLowerCase() === "skill.md";
    });
  }
  if (skillIdx === -1) throw new Error("该文件夹顶层缺少 SKILL.md 文件");

  const skill = all[skillIdx];
  if (skill.size > MAX_FILE_BYTES) throw new Error("SKILL.md 超过 256KB 上限");
  const text = await skill.text();
  const fm = parseFrontmatter(text);
  if (!fm.body) throw new Error("技能正文为空：frontmatter（--- 块）之后需要有内容");

  const entries = all.map((f) => {
    if (f === skill) return {file: f, relPath: "SKILL.md"};
    const rel = f.webkitRelativePath || f.name;
    const rest = rel.length > first.length ? rel.slice(first.length).replace(/^\//, "") : f.name;
    return {file: f, relPath: rest};
  });

  return {
    text,
    fm,
    fallbackName: slugify(first),
    entries,
    label: all.length > 1 ? `${first}（${all.length} 个文件）` : `${first}`,
  };
}

// ── Dialog ─────────────────────────────────────────────────────────────────

interface SkillUploadDialogProps {
  /** Current skill list — used for same-name (clash) warnings. */
  existing: SkillInfo[];
  onClosed: () => void;
  onUploaded: (name: string) => void;
}

/**
 * "上传技能" dialog on the skill market (Explore page).
 *
 * Conditionally mounted by the parent (same pattern as the workspace tree's
 * naming/delete dialogs), so all state is fresh on each open.
 *
 * Accepts either a whole skill folder (SKILL.md + helper files, structure
 * preserved) or a single SKILL.md file. The file is parsed locally (mirroring
 * `backend/cortex/skills.py`), the name/description/category are prefilled
 * and stay editable, then the files are written into the user's HIDDEN skill
 * store (`~/.cortex/skills/<uid>/<name>/`, off the workspace) via
 * `POST /agent/skills` — the skill is invocable immediately (the market
 * refreshes via `GET /agent/skills`, which re-scans on every request).
 */
export function SkillUploadDialog({existing, onClosed, onUploaded}: SkillUploadDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [analyzing, setAnalyzing] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [originalName, setOriginalName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<SkillCategory>("other");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const resetSelection = () => {
    setSelection(null);
    setAnalysisError(null);
    setUploadError(null);
    setName("");
    setOriginalName("");
    setDescription("");
    setCategory("other");
  };

  // `e.target.files` is a LIVE view of the input — clearing the input value
  // (so re-picking the same file fires onChange) would empty the list, so
  // snapshot the File objects first.
  const handlePicked = (list: FileList | null, kind: "file" | "folder") => {
    if (!list || !list.length) return;
    const files = Array.from(list);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (folderInputRef.current) folderInputRef.current.value = "";
    void processPicked(files, kind);
  };

  const processPicked = async (files: File[], kind: "file" | "folder") => {
    setAnalyzing(true);
    setSelection(null);
    setAnalysisError(null);
    setUploadError(null);
    try {
      const sel = kind === "file" ? await analyzeFile(files[0]) : await analyzeFolder(files);
      setSelection(sel);
      const orig = sel.fm.name && NAME_RE.test(sel.fm.name) ? sel.fm.name : sel.fallbackName;
      setName(orig);
      setOriginalName(orig);
      setDescription(sel.fm.description || "");
      // Prefill the category from the file when valid, else the name-based
      // default (known skills keep their market grouping).
      setCategory(isKnownCategory(sel.fm.category) ? sel.fm.category : skillMeta(orig).category);
    } catch (e) {
      setAnalysisError(e instanceof Error ? e.message : "解析失败，请换一个文件试试");
    } finally {
      setAnalyzing(false);
    }
  };

  const trimmedName = name.trim();
  const nameValid = NAME_RE.test(trimmedName);
  const nameError = trimmedName && !nameValid
    ? "名称支持中文、字母（大小写均可）、数字和连字符，需以中文、字母或数字开头，且不超过 64 字符"
    : null;

  // Same-name outcomes: builtin wins on invocation, custom gets overwritten.
  const clash = selection && nameValid ? existing.find((s) => s.name === trimmedName) : undefined;

  // Renaming: the uploaded skill gets the new name, but the OLD-name skill is
  // a separate workspace dir and must be deleted by hand if the user wants.
  const renamedFrom =
    selection && nameValid && originalName && originalName !== trimmedName ? originalName : null;
  const staleOld = renamedFrom ? existing.find((s) => s.name === renamedFrom) : undefined;

  const descValid = !!description.trim();
  const canUpload = !!selection && nameValid && descValid && !analyzing && !busy;

  const doUpload = async () => {
    if (!selection || !canUpload) return;
    setBusy(true);
    setUploadError(null);
    try {
      // Rewrite the skill file so its frontmatter matches the dialog inputs.
      // The description is flattened to one line (frontmatter is line-based).
      const desc = description.trim().replace(/\s*\n\s*/g, " ").replace(/^["']|["']$/g, "");
      const normalized = normalizeSkillMd(selection.text, trimmedName, desc, category);
      const entries = selection.entries.map((e) =>
        e.relPath === "SKILL.md"
          ? {file: new File([normalized], "SKILL.md", {type: "text/markdown"}), relPath: "SKILL.md"}
          : e,
      );
      await skillsApi.upload(trimmedName, entries);
      onUploaded(trimmedName);
      onClosed();
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : "上传失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal.Backdrop
        isDismissable={!busy}
        isOpen
        onOpenChange={(open) => {
          if (!open && !busy) onClosed();
        }}
      >
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-[440px]">
            <Modal.Header>
              <span className="bg-foreground/10 text-foreground flex size-9 shrink-0 items-center justify-center rounded-full">
                <ArrowUpFromLine className="size-4" />
              </span>
              <Modal.Heading>上传技能</Modal.Heading>
              <span className="flex-1" />
              <Modal.CloseTrigger isDisabled={busy} />
            </Modal.Header>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void doUpload();
              }}
            >
              <Modal.Body>
                {/* Step 1: pick the skill (folder or single SKILL.md) */}
                {selection ? (
                  <div className="border-border flex items-center gap-3 rounded-xl border px-4 py-3">
                    <span className="bg-foreground/10 text-foreground flex size-9 shrink-0 items-center justify-center rounded-full">
                      <FileText className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{selection.label}</p>
                      <p className="text-muted line-clamp-2 text-xs">
                        {selection.entries.length > 1
                          ? `${selection.entries.length} 个文件（含 SKILL.md，结构保留）`
                          : "单个 SKILL.md 文件"}
                      </p>
                    </div>
                    <Button isDisabled={busy} size="sm" variant="tertiary" onPress={resetSelection}>
                      重新选择
                    </Button>
                  </div>
                ) : (
                  <div className="border-border flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-8">
                    {analyzing ? (
                      <p className="text-muted text-sm">解析中…</p>
                    ) : (
                      <>
                        <p className="text-muted text-sm">选择技能文件夹或单个 SKILL.md 文件</p>
                        <div className="flex w-full flex-wrap gap-2">
                          <Button
                            className="min-w-36 flex-1"
                            size="sm"
                            variant="tertiary"
                            onPress={() => folderInputRef.current?.click()}
                          >
                            <FolderArrowUp className="size-4" />
                            <span>选择技能文件夹</span>
                          </Button>
                          <Button
                            className="min-w-36 flex-1"
                            size="sm"
                            variant="tertiary"
                            onPress={() => fileInputRef.current?.click()}
                          >
                            <FileText className="size-4" />
                            <span>选择 SKILL.md</span>
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* Step 2: confirm the name (the / command that invokes it) */}
                <div className="mt-4">
                  <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="skill-upload-name">
                    技能名称
                  </Label>
                  <Input
                    className="w-full"
                    id="skill-upload-name"
                    disabled={!selection || busy}
                    placeholder="例如 my-skill"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  {nameError ? (
                    <p className="text-danger mt-1.5 text-xs">{nameError}</p>
                  ) : null}
                  {clash ? (
                    <p className="text-warning mt-1.5 text-xs">
                      {clash.source === "builtin"
                        ? `与内置技能 /${clash.name} 同名，调用时内置技能优先生效，该技能不会生效`
                        : clash.source === "shared"
                          ? `已有共享技能 /${clash.name}，上传后你的版本优先生效`
                          : `将覆盖已有的同名技能 /${clash.name}`}
                    </p>
                  ) : null}
                  {staleOld ? (
                    <p className="text-warning mt-1.5 text-xs">
                      这是重命名：原技能 /{renamedFrom} 不会被自动删除，上传后如不再需要，请在技能卡片上点「删除」
                    </p>
                  ) : null}
                </div>

                {/* Step 3: description (card text) + category (market grouping) */}
                <div className="mt-4">
                  <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="skill-upload-desc">
                    技能描述
                  </Label>
                  <TextArea
                    aria-label="技能描述"
                    className="w-full"
                    id="skill-upload-desc"
                    disabled={!selection || busy}
                    maxLength={200}
                    placeholder="一句话说清这个技能做什么（会显示在技能卡片上）"
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                  {selection && !descValid ? (
                    <p className="text-danger mt-1.5 text-xs">请填写技能描述</p>
                  ) : null}
                </div>

                <div className="mt-4">
                  <Label className="text-muted mb-1.5 text-xs font-medium">技能分类</Label>
                  <Select
                    aria-label="技能分类"
                    isDisabled={!selection || busy}
                    value={category}
                    onChange={(v) => {
                      if (typeof v === "string") setCategory(v as SkillCategory);
                    }}
                    variant="secondary"
                  >
                    <Select.Trigger className="flex w-full items-center gap-2">
                      <Select.Value />
                      <Select.Indicator />
                    </Select.Trigger>
                    <Select.Popover>
                      <ListBox>
                        {SKILL_CATEGORIES.map((c) => (
                          <ListBox.Item key={c.id} id={c.id} textValue={c.label}>
                            {c.label}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        ))}
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </div>

                {analysisError ? (
                  <p className="text-danger mt-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs">
                    {analysisError}
                  </p>
                ) : null}
                {uploadError ? (
                  <p className="text-danger mt-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs">
                    {uploadError}
                  </p>
                ) : null}
              </Modal.Body>
              <Modal.Footer>
                <Button isDisabled={busy} variant="tertiary" onPress={onClosed}>
                  取消
                </Button>
                {/* Monochrome (see globals.css) — the dialog avoids the accent blue. */}
                <Button data-monochrome="true" isDisabled={!canUpload} isPending={busy} type="submit">
                  上传
                </Button>
              </Modal.Footer>
            </form>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>

      {/* File pickers (webkitdirectory is non-standard, hence the spread bypass). */}
      <input
        aria-hidden="true"
        className="hidden"
        ref={fileInputRef}
        tabIndex={-1}
        type="file"
        accept=".md,.markdown"
        onChange={(e) => handlePicked(e.target.files, "file")}
      />
      <input
        aria-hidden="true"
        className="hidden"
        multiple
        ref={folderInputRef}
        tabIndex={-1}
        type="file"
        {...{webkitdirectory: ""}}
        onChange={(e) => handlePicked(e.target.files, "folder")}
      />
    </>
  );
}
