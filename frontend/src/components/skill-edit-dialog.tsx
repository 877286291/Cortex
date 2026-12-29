"use client";

/**
 * 编辑技能 — the only edit surface for the user's OWN skills. They no longer
 * live in the workspace (the file tree is user files only), so the Explore
 * page 编辑 menu item opens this dialog: name (rename), description, category
 * and the full instruction body. Save = `PUT /agent/skills/<name>`.
 */
import {Pencil} from "@gravity-ui/icons";
import {Button, Input, Label, ListBox, Modal, Select, TextArea} from "@heroui/react";
import {useEffect, useState} from "react";

import {
  SKILL_CATEGORIES,
  isKnownCategory,
  skillMeta,
  type SkillCategory,
} from "../data/skills";
import {skillsApi, type SkillInfo} from "../lib/api";

/** Same as the backend `NAME_RE` — Chinese / letters (case kept) / digits / hyphens. */
const NAME_RE = /^[一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]{0,63}$/;

interface SkillEditDialogProps {
  /** The card the 编辑 action came from. */
  skill: SkillInfo;
  /** The current full list — for same-name clash hints after a rename. */
  existing: SkillInfo[];
  onClosed: () => void;
  onSaved: (name: string) => void;
}

export function SkillEditDialog({skill, existing, onClosed, onSaved}: SkillEditDialogProps) {
  const [loading, setLoading] = useState(!!skill.name);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<SkillCategory>("other");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!skill.name) return;
    let cancelled = false;
    skillsApi
      .get(skill.name)
      .then((c) => {
        if (cancelled) return;
        setName(c.name);
        setDescription(c.description);
        setCategory(isKnownCategory(c.category) ? c.category : skillMeta(c.name).category);
        setBody(c.body);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "读取技能内容失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.name]);

  const trimmedName = name.trim();
  const nameValid = NAME_RE.test(trimmedName);
  const nameError = trimmedName && !nameValid
    ? "名称支持中文、字母（大小写均可）、数字和连字符，需以中文、字母或数字开头，且不超过 64 字符"
    : null;
  // Renaming onto another EXISTING skill name would orphan the old card.
  const renameClash =
    nameValid &&
    trimmedName !== skill.name &&
    existing.some((s) => s.name === trimmedName)
      ? existing.find((s) => s.name === trimmedName)!
      : undefined;
  const descValid = !!description.trim();
  const canSave = !loading && !busy && nameValid && !renameClash && descValid && !!body.trim();

  const doSave = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const desc = description.trim().replace(/\s*\n\s*/g, " ").replace(/^["']|["']$/g, "");
      await skillsApi.save(skill.name || trimmedName, {
        create: !skill.name,
        newName: trimmedName,
        description: desc,
        category,
        body,
      });
      onSaved(trimmedName);
      onClosed();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal.Backdrop
      isDismissable={!busy}
      isOpen
      onOpenChange={(open) => {
        if (!open && !busy) onClosed();
      }}
    >
      <Modal.Container>
        <Modal.Dialog className="sm:max-w-[520px]">
          <Modal.Header className="mb-4 flex-row items-center">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cortex-tint)] text-[var(--cortex-ink)]">
              <Pencil className="size-4" />
            </span>
            <Modal.Heading>{skill.name ? "编辑技能" : "新建技能"}</Modal.Heading>
            <span className="flex-1" />
            <Modal.CloseTrigger isDisabled={busy} />
          </Modal.Header>
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              void doSave();
            }}
          >
            <Modal.Body>
              {loading ? (
                <p className="text-muted py-6 text-center text-sm">读取技能内容…</p>
              ) : loadError ? (
                <p className="text-danger rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs">
                  {loadError}
                </p>
              ) : (
                <>
                  <div>
                    <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="skill-edit-name">
                      技能名称
                    </Label>
                    <Input
                      className="w-full"
                      id="skill-edit-name"
                      disabled={busy}
                      placeholder="例如 my-skill"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                    {nameError ? (
                      <p className="text-danger mt-1.5 text-xs">{nameError}</p>
                    ) : renameClash ? (
                      <p className="text-warning mt-1.5 text-xs">
                        已有技能 /{renameClash.name}，保存会重命名到已被占用的名称
                      </p>
                    ) : skill.name && trimmedName !== skill.name ? (
                      <p className="text-muted mt-1.5 text-xs">
                        重命名后新的调用命令是 /{trimmedName}，项目需重新绑定（旧名 /{skill.name} 失效）
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-4">
                    <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="skill-edit-desc">
                      技能描述
                    </Label>
                    <TextArea
                      aria-label="技能描述"
                      className="w-full"
                      id="skill-edit-desc"
                      disabled={busy}
                      maxLength={200}
                      placeholder="一句话说清这个技能做什么（会显示在技能卡片上）"
                      rows={2}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                    {!descValid ? (
                      <p className="text-danger mt-1.5 text-xs">请填写技能描述</p>
                    ) : null}
                  </div>

                  <div className="mt-4">
                    <Label className="text-muted mb-1.5 text-xs font-medium">技能分类</Label>
                    <Select
                      aria-label="技能分类"
                      isDisabled={busy}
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

                  <div className="mt-4">
                    <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="skill-edit-body">
                      技能正文（指令内容）
                    </Label>
                    <TextArea
                      aria-label="技能正文"
                      className="font-mono w-full"
                      id="skill-edit-body"
                      disabled={busy}
                      placeholder="具体的步骤和输出格式（纯 Markdown，无需 frontmatter）"
                      rows={10}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                    />
                  </div>

                  {error ? (
                    <p className="text-danger mt-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs">
                      {error}
                    </p>
                  ) : null}
                </>
              )}
            </Modal.Body>
            <Modal.Footer className="shrink-0">
              <Button isDisabled={busy} variant="tertiary" onPress={onClosed}>
                取消
              </Button>
              <Button isDisabled={loading || !canSave} isPending={busy} type="submit">
                保存
              </Button>
            </Modal.Footer>
          </form>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
