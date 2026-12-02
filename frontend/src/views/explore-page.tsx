"use client";

import {ArrowUpFromLine, Magnifier} from "@gravity-ui/icons";
import {Button, Chip, Input, Skeleton} from "@heroui/react";
import {PromptSuggestion} from "@heroui-pro/react";
import {useCallback, useEffect, useMemo, useState} from "react";

import {SkillUploadDialog} from "../components/skill-upload-dialog";
import {
  SKILL_CATEGORIES,
  skillCategoryLabel,
  skillMeta,
  skillTitle,
  type SkillCategoryDef,
} from "../data/skills";
import {skillsApi, type SkillInfo} from "../lib/api";

const SKELETON_COUNT = 6;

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

  // Categories that actually have skills, in the fixed display order.
  const presentCategories = useMemo<SkillCategoryDef[]>(() => {
    if (!skills) return [];
    return SKILL_CATEGORIES.filter((c) => skills.some((s) => skillMeta(s.name).category === c.id));
  }, [skills]);

  const filtered = useMemo(() => {
    if (!skills) return [] as SkillInfo[];
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (category !== "all" && skillMeta(s.name).category !== category) return false;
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

            {/* Toolbar: search + category filter */}
            <div className="flex flex-col gap-3 md:flex-row md:items-center">
              <div className="relative w-full md:max-w-xs">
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
                {filtered.map((skill) => (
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
                          {skillCategoryLabel(skillMeta(skill.name).category)}
                        </Chip>
                        {skill.source === "custom" ? (
                          <Chip size="sm" color="accent" variant="soft">
                            我的
                          </Chip>
                        ) : null}
                      </PromptSuggestion.ItemTags>
                      <PromptSuggestion.ItemMeta>
                        <span className="font-mono">/{skill.name}</span>
                      </PromptSuggestion.ItemMeta>
                    </PromptSuggestion.ItemFooter>
                  </PromptSuggestion.Item>
                ))}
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
