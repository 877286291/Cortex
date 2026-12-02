"use client";

import {ArrowUpFromLine, FileText, FolderArrowUp} from "@gravity-ui/icons";
import {Button, Input, Label, Modal} from "@heroui/react";
import {useRef, useState} from "react";

import {workspaceApi, type SkillInfo} from "../lib/api";

// ── SKILL.md parsing (frontend mirror of backend/cortex/skills.py) ────────

/** Same as the backend `NAME_RE` — skill names are short lowercase slugs. */
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_FILE_BYTES = 256 * 1024;

interface Frontmatter {
  /** `name:` value (lowercased), null when missing. */
  name: string | null;
  description: string;
  /** Content after the closing `---` (the whole file when no frontmatter). */
  body: string;
  hasFrontmatter: boolean;
}

function parseFrontmatter(text: string): Frontmatter {
  const t = (text || "").trim();
  const lines = t.split("\n");
  if (!t.startsWith("---")) {
    return {name: null, description: "", body: t, hasFrontmatter: false};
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
    return {name: null, description: "", body: t, hasFrontmatter: false};
  }
  let name: string | null = null;
  let description = "";
  for (let i = 1; i < end; i++) {
    const idx = lines[i].indexOf(":");
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim();
    const v = lines[i].slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (k === "name") name = v.toLowerCase();
    else if (k === "description") description = v.slice(0, 200);
  }
  return {
    name,
    description,
    body: lines.slice(end + 1).join("\n").trim(),
    hasFrontmatter: true,
  };
}

/**
 * Ensure the frontmatter carries the (possibly user-edited) name so the
 * uploaded `/<name>` command matches what the user saw in the dialog.
 * Inserts a minimal frontmatter block when the file has none.
 */
function normalizeSkillMd(text: string, name: string): string {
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
      let replaced = false;
      for (let i = 1; i < end; i++) {
        if (/^name\s*:/i.test(lines[i])) {
          lines[i] = `name: ${name}`;
          replaced = true;
        }
      }
      if (!replaced) lines.splice(1, 0, `name: ${name}`);
      return lines.join("\n");
    }
  }
  return `---\nname: ${name}\n---\n\n${t}`;
}

function slugify(s: string): string {
  const slug = (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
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
 * `backend/cortex/skills.py`), the skill name is prefilled from the
 * frontmatter and stays editable, then the files are written into the user's
 * workspace `skills/<name>/` via the regular upload endpoint — no restart,
 * the skill is invocable immediately (the market refreshes via
 * `GET /agent/skills`, which re-scans the directory on every request).
 */
export function SkillUploadDialog({existing, onClosed, onUploaded}: SkillUploadDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [analyzing, setAnalyzing] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const resetSelection = () => {
    setSelection(null);
    setAnalysisError(null);
    setUploadError(null);
    setName("");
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
      setName(sel.fm.name && NAME_RE.test(sel.fm.name) ? sel.fm.name : sel.fallbackName);
    } catch (e) {
      setAnalysisError(e instanceof Error ? e.message : "解析失败，请换一个文件试试");
    } finally {
      setAnalyzing(false);
    }
  };

  const trimmedName = name.trim();
  const nameValid = NAME_RE.test(trimmedName);
  const nameError = trimmedName && !nameValid
    ? "名称仅支持小写字母、数字和连字符，需以字母或数字开头，且不超过 64 字符"
    : null;

  // Same-name outcomes: builtin wins on invocation, custom gets overwritten.
  const clash = selection && nameValid ? existing.find((s) => s.name === trimmedName) : undefined;

  const canUpload = !!selection && nameValid && !analyzing && !busy;

  const doUpload = async () => {
    if (!selection || !canUpload) return;
    setBusy(true);
    setUploadError(null);
    try {
      // Rewrite the skill file so its `name:` matches the (edited) input.
      const normalized = normalizeSkillMd(selection.text, trimmedName);
      const entries = selection.entries.map((e) =>
        e.relPath === "SKILL.md"
          ? {file: new File([normalized], "SKILL.md", {type: "text/markdown"}), relPath: "SKILL.md"}
          : e,
      );
      await workspaceApi.uploadFiles(entries, `skills/${trimmedName}`);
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
                        {selection.fm.description || "未填写描述，将显示为技能名称"}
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
                        : `将覆盖已有的同名技能 /${clash.name}`}
                    </p>
                  ) : null}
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
