"use client";

import {ArrowUpFromLine, EllipsisVertical, Magnifier} from "@gravity-ui/icons";
import {Button, Chip, Dropdown, Input, Skeleton} from "@heroui/react";
import {PromptSuggestion} from "@heroui-pro/react";
import {useCallback, useEffect, useMemo, useState} from "react";

import {SkillEditDialog} from "../components/skill-edit-dialog";
import {SkillUploadDialog} from "../components/skill-upload-dialog";
import {
  SKILL_CATEGORIES,
  effectiveCategory,
  skillCategoryLabel,
  skillTitle,
  type SkillCategoryDef,
} from "../data/skills";
import {skillsApi, type SkillInfo} from "../lib/api";

const SKELETON_COUNT = 6;

type SkillAction = "publish" | "unpublish" | "install" | "uninstall" | "restore" | "delete" | "update" | "edit";

/** Semantic button color: red = takes a skill away (下架/卸载/删除),
 * blue (accent) = makes one available (发布/安装/取回). */
function actionClass(action: SkillAction): string {
  return action === "unpublish" || action === "uninstall" || action === "delete"
    ? "text-danger"
    : "text-accent";
}

/** The card's actions, if any (builtin cards have none). */
function cardActions(skill: SkillInfo): {label: string; action: SkillAction}[] {
  if (skill.source === "installed") {
    // 一键更新: the owner re-published after this install (content changed).
    return skill.update_available
      ? [
          {label: "更新", action: "update"},
          {label: "卸载", action: "uninstall"},
        ]
      : [{label: "卸载", action: "uninstall"}];
  }
  if (skill.source === "shared") {
    // The publisher's own card offers 取回 (copy the published version back
    // into their hidden skill store to keep editing — only visible once the
    // local copy is gone, since a local copy hides the shared entry).
    return skill.mine
      ? [{label: "取回", action: "restore"}, {label: "下架", action: "unpublish"}]
      : [{label: "安装", action: "install"}];
  }
  if (skill.source === "custom") {
    const actions: {label: string; action: SkillAction}[] = [];
    if (!skill.published_by_other) {
      // A local copy that is already published offers 更新已发布 AND 下架 —
      // the unpublish acts on the shared entry even though the card is custom
      // (the local copy only hides the shared one from this user's list).
      actions.push({label: skill.has_published ? "更新已发布" : "发布", action: "publish"});
      if (skill.has_published) actions.push({label: "下架", action: "unpublish"});
    }
    // 编辑 opens the edit dialog (skills are hidden — this is the only edit
    // surface); 删除 removes the user's own copy.
    actions.push({label: "编辑", action: "edit"});
    actions.push({label: "删除", action: "delete"});
    return actions;
  }
  return [];
}

/**
 * 技能市场（探索页）。
 *
 * Lists the user's invocable skills (builtin + workspace) as a browsable
 * market, styled with the same `PromptSuggestion` card language as the
 * library page so the two feel like one product. Data comes from the
 * backend (`skillsApi.list()`); display names and categories are assigned on
 * the frontend (see `data/skills.ts`). Clicking a card opens a fresh chat
 * prefilled with the skill's `/<name>` command.
 */
export function ExplorePage() {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null); // null = loading
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [uploadOpen, setUploadOpen] = useState(false);
  /** The custom skill being edited (编辑 dialog), null when closed. */
  const [editSkill, setEditSkill] = useState<SkillInfo | null>(null);
  /** `<name>:<action>` of the in-flight card mutation (publish/unpublish/install). */
  const [acting, setActing] = useState<string | null>(null);
  /** Transient result line under the toolbar; cleared after a few seconds. */
  const [notice, setNotice] = useState<{kind: "ok" | "err"; text: string} | null>(null);

  // Load once on mount; state is only set inside the async callbacks (avoids
  // synchronous setState-in-effect). The `alive` guard drops a late response.
  useEffect(() => {
    let alive = true;
    skillsApi
      .list()
      .then((list) => {
        if (alive) setSkills(list);
      })
      .catch(() => {
        if (!alive) return;
        setSkills([]);
        setError("暂时无法加载技能列表，请确认后端服务已启动后重试。");
      });
    return () => {
      alive = false;
    };
  }, []);

  // Re-fetch after uploading a skill (the backend re-scans the workspace
  // `skills/` dir on every request, so the new skill is listed immediately).
  const refreshSkills = useCallback(async () => {
    try {
      setSkills(await skillsApi.list());
      setError(null);
    } catch {
      // Refresh failure keeps the previously loaded list as-is.
    }
  }, []);

  // The notice line fades away on its own.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  // Publish / unpublish / install / uninstall / restore / update — then
  // re-fetch (the shared library, install dir and my-skills dir are re-scanned
  // per request). 编辑 is a local dialog, handled before any API call.
  const runAction = useCallback(async (skill: SkillInfo, action: SkillAction) => {
    if (action === "edit") {
      setEditSkill(skill);
      return;
    }
    setActing(`${skill.name}:${action}`);
    setNotice(null);
    try {
      if (action === "publish") await skillsApi.publish(skill.name);
      else if (action === "unpublish") await skillsApi.unpublish(skill.name);
      else if (action === "uninstall") await skillsApi.uninstall(skill.name);
      else if (action === "restore") await skillsApi.restore(skill.name);
      else if (action === "delete") await skillsApi.delete(skill.name);
      else if (action === "update") await skillsApi.update(skill.name);
      else await skillsApi.install(skill.name);
      setNotice({
        kind: "ok",
        text:
          action === "publish"
            ? `已发布 /${skill.name}，已上架技能市场`
            : action === "unpublish"
              ? `已下架 /${skill.name}`
              : action === "uninstall"
                ? `已卸载 /${skill.name}，需要时可在技能市场重新安装`
                : action === "restore"
                  ? `已把 /${skill.name} 取回，点「编辑」修改后「更新已发布」即可同步给所有人`
                  : action === "update"
                    ? `已把 /${skill.name} 更新到最新发布版本`
                    : action === "delete"
                    ? skill.has_published
                      ? `已删除 /${skill.name}（技能市场中的已发布版本仍在，点「下架」移除）`
                      : `已删除 /${skill.name}`
                    : `已安装 /${skill.name}，现在可以直接 /${skill.name} 调用`,
      });
      setSkills(await skillsApi.list());
      setError(null);
    } catch (e) {
      setNotice({kind: "err", text: e instanceof Error ? e.message : "操作失败，请重试"});
    } finally {
      setActing(null);
    }
  }, []);

  // Categories that actually have skills, in the fixed display order.
  const presentCategories = useMemo<SkillCategoryDef[]>(() => {
    if (!skills) return [];
    return SKILL_CATEGORIES.filter((c) => skills.some((s) => effectiveCategory(s.name, s.category) === c.id));
  }, [skills]);

  const filtered = useMemo(() => {
    if (!skills) return [] as SkillInfo[];
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (category !== "all" && effectiveCategory(s.name, s.category) !== category) return false;
      if (q && !s.name.toLowerCase().includes(q) && !s.description.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [skills, query, category]);

  const loading = skills === null && !error;

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[960px] flex-col px-4 py-8">
        {loading ? (
          <PromptSuggestion variant="card">
            <PromptSuggestion.Header>
              <PromptSuggestion.Title>技能市场</PromptSuggestion.Title>
            </PromptSuggestion.Header>
            <PromptSuggestion.Items>
              {Array.from({length: SKELETON_COUNT}).map((_, i) => (
                <PromptSuggestion.Item key={i}>
                  <PromptSuggestion.ItemHeader>
                    <PromptSuggestion.ItemTitle>
                      <Skeleton className="h-4 w-24" />
                    </PromptSuggestion.ItemTitle>
                    <PromptSuggestion.ItemDescription>
                      <Skeleton className="h-3 w-full" />
                      <Skeleton className="h-3 w-4/5" />
                    </PromptSuggestion.ItemDescription>
                  </PromptSuggestion.ItemHeader>
                  <PromptSuggestion.ItemFooter>
                    <PromptSuggestion.ItemTags>
                      <Skeleton className="h-5 w-14 rounded-full" />
                    </PromptSuggestion.ItemTags>
                    <PromptSuggestion.ItemMeta>
                      <Skeleton className="h-3 w-16" />
                    </PromptSuggestion.ItemMeta>
                  </PromptSuggestion.ItemFooter>
                </PromptSuggestion.Item>
              ))}
            </PromptSuggestion.Items>
          </PromptSuggestion>
        ) : error ? (
          <MarketEmpty title="加载失败" body={error} />
        ) : (
          <PromptSuggestion variant="card">
            <PromptSuggestion.Header>
              <PromptSuggestion.Title>技能市场</PromptSuggestion.Title>
              <PromptSuggestion.Description>
                浏览可用技能，点击卡片即可在新对话中调用；在输入框里敲 / 也能快速找到。
              </PromptSuggestion.Description>
            </PromptSuggestion.Header>

            {/* Toolbar: search on its own row; category filter + upload below it */}
            <div className="flex flex-col gap-3">
              <div className="relative w-full">
                <Magnifier className="text-muted pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                <Input
                  aria-label="搜索技能"
                  className="pl-9"
                  placeholder="搜索技能名称或描述…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  variant="secondary"
                />
              </div>

              <div className="flex flex-col gap-3 md:flex-row md:items-center">
              {presentCategories.length >= 2 ? (
                <div className="-mx-1 flex flex-1 gap-1.5 overflow-x-auto px-1 pb-0.5">
                  <CategoryChip
                    active={category === "all"}
                    label="全部"
                    onPress={() => setCategory("all")}
                  />
                  {presentCategories.map((c) => (
                    <CategoryChip
                      key={c.id}
                      active={category === c.id}
                      label={c.label}
                      onPress={() => setCategory(c.id)}
                    />
                  ))}
                </div>
              ) : (
                <span className="flex-1" />
              )}

              <Button
                className="shrink-0"
                size="sm"
                variant="tertiary"
                onPress={() => setUploadOpen(true)}
              >
                <ArrowUpFromLine className="size-4" />
                <span>上传技能</span>
              </Button>
              </div>
            </div>

            {notice ? (
              <p
                className={
                  notice.kind === "err" ? "text-danger text-sm" : "text-foreground text-sm"
                }
              >
                {notice.text}
              </p>
            ) : null}

            {filtered.length === 0 ? (
              <MarketEmpty
                title={skills && skills.length ? "没有匹配的技能" : "还没有技能"}
                body={
                  skills && skills.length
                    ? "换个关键词或分类再试试。"
                    : "在对话里让 Cortex 帮你把常用流程沉淀成技能，或点「上传技能」导入现成的技能文件，它们会出现在这里。"
                }
              />
            ) : (
              <PromptSuggestion.Items>
                {filtered.map((skill) => {
                  const actions = cardActions(skill);
                  return (
                    <PromptSuggestion.Item
                      key={`${skill.source}:${skill.name}`}
                      href={`/new?prompt=${encodeURIComponent(`/${skill.name} `)}`}
                    >
                      <PromptSuggestion.ItemHeader>
                        <PromptSuggestion.ItemTitle>{skillTitle(skill.name)}</PromptSuggestion.ItemTitle>
                        <PromptSuggestion.ItemDescription>
                          <span className="text-muted line-clamp-3">{skill.description}</span>
                        </PromptSuggestion.ItemDescription>
                      </PromptSuggestion.ItemHeader>
                      <PromptSuggestion.ItemFooter>
                        <PromptSuggestion.ItemTags>
                          <Chip size="sm" variant="soft">
                            {skillCategoryLabel(effectiveCategory(skill.name, skill.category))}
                          </Chip>
                          {skill.source === "custom" ? (
                            <Chip size="sm" color="accent" variant="soft">
                              我的
                            </Chip>
                          ) : skill.source === "installed" ? (
                            <Chip size="sm" variant="soft">
                              已安装
                            </Chip>
                          ) : skill.source === "shared" ? (
                            <Chip size="sm" variant="soft">
                              共享
                            </Chip>
                          ) : null}
                        </PromptSuggestion.ItemTags>
                        <PromptSuggestion.ItemMeta>
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-mono">/{skill.name}</span>
                            {skill.source === "shared" && !skill.mine && skill.publisher ? (
                              <span className="text-muted shrink-0 text-xs">来自 {skill.publisher}</span>
                            ) : null}
                            {/* Actions live in a ⋯ menu: the footer row is narrow,
                                and 2–3 inline buttons crushed the chips on the left. */}
                            {actions.length ? (
                              <Dropdown>
                                <Dropdown.Trigger
                                  aria-label={`操作 /${skill.name}`}
                                  className="text-muted hover:bg-foreground/10 hover:text-foreground ml-auto flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors"
                                  isDisabled={acting !== null}
                                  // The card itself is a link — keep opening the
                                  // menu from navigating away.
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                  }}
                                >
                                  <EllipsisVertical className="size-4" />
                                </Dropdown.Trigger>
                                <Dropdown.Popover className="z-50" placement="bottom end">
                                  <Dropdown.Menu aria-label={`/${skill.name} 操作`}>
                                    {actions.map((a) => (
                                      <Dropdown.Item
                                        key={a.action}
                                        className={actionClass(a.action)}
                                        onPress={() => void runAction(skill, a.action)}
                                      >
                                        {a.label}
                                      </Dropdown.Item>
                                    ))}
                                  </Dropdown.Menu>
                                </Dropdown.Popover>
                              </Dropdown>
                            ) : null}
                          </span>
                        </PromptSuggestion.ItemMeta>
                      </PromptSuggestion.ItemFooter>
                    </PromptSuggestion.Item>
                  );
                })}
              </PromptSuggestion.Items>
            )}
          </PromptSuggestion>
        )}
      </div>

      {uploadOpen ? (
        <SkillUploadDialog
          existing={skills ?? []}
          onClosed={() => setUploadOpen(false)}
          onUploaded={() => void refreshSkills()}
        />
      ) : null}
      {editSkill ? (
        <SkillEditDialog
          skill={editSkill}
          existing={skills ?? []}
          onClosed={() => setEditSkill(null)}
          onSaved={(name) => {
            setNotice({kind: "ok", text: `已保存 /${name}`});
            void refreshSkills();
          }}
        />
      ) : null}
    </div>
  );
}

function CategoryChip({
  active,
  label,
  onPress,
}: {
  active: boolean;
  label: string;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onPress}
      className={
        "h-8 shrink-0 cursor-[var(--cursor-interactive)] rounded-full px-3.5 text-sm font-medium " +
        (active
          ? "bg-foreground text-background"
          : "bg-surface-secondary text-foreground hover:bg-surface-hover")
      }
    >
      {label}
    </button>
  );
}

function MarketEmpty({title, body}: {title: string; body: string}) {
  return (
    <div className="text-muted flex flex-col items-center justify-center gap-1.5 py-16 text-center">
      <p className="text-foreground text-sm font-medium">{title}</p>
      <p className="max-w-xs text-sm">{body}</p>
    </div>
  );
}
