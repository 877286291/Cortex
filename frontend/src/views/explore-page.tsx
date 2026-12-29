"use client";

import {ArrowUpFromLine, BookOpen, Bulb, Code, EllipsisVertical, FileText, Globe, MagicWand, PencilToLine} from "@gravity-ui/icons";
import {Dropdown, Skeleton} from "@heroui/react";
import Link from "next/link";
import {useCallback, useEffect, useMemo, useState, type ReactNode} from "react";

import {CatalogSearch} from "../components/catalog-search";
import {SectionPage} from "../components/section-page";
import {SkillEditDialog} from "../components/skill-edit-dialog";
import {SkillVersions} from "../components/skill-versions";
import {SkillUploadDialog} from "../components/skill-upload-dialog";
import {
  SKILL_CATEGORIES,
  effectiveCategory,
  skillCategoryLabel,
  skillTitle,
  type SkillCategory,
  type SkillCategoryDef,
} from "../data/skills";
import {skillsApi, type SkillInfo} from "../lib/api";

const SKELETON_COUNT = 6;
const skillGrid = "grid grid-cols-1 gap-4 @xl:grid-cols-2 @4xl:grid-cols-3";
const SKILL_ICONS: Record<SkillCategory, typeof MagicWand> = {
  creative: Bulb,
  research: BookOpen,
  writing: PencilToLine,
  productivity: FileText,
  language: Globe,
  engineering: Code,
  other: MagicWand,
};

type SkillAction = "history" | "publish" | "unpublish" | "install" | "uninstall" | "restore" | "delete" | "update" | "edit";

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
          {label: "版本历史", action: "history"},
          {label: "更新", action: "update"},
          {label: "卸载", action: "uninstall"},
        ]
      : [{label: "版本历史", action: "history"}, {label: "卸载", action: "uninstall"}];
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
    actions.push({label: "版本历史", action: "history"});
    actions.push({label: "编辑", action: "edit"});
    actions.push({label: "删除", action: "delete"});
    return actions;
  }
  return [];
}

export function ExplorePage() {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null); // null = loading
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState("all");
  const [history, setHistory] = useState<SkillInfo | null>(null);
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
    if (action === "history") {
      setHistory(skill);
      return;
    }
    if ((action === "delete" || action === "uninstall") &&
        !window.confirm(`确定${action === "delete" ? "删除" : "卸载"} /${skill.name}？本地副本和版本历史将一并删除。`)) return;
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

  // An edit or removal may take away the current category or hide the filters.
  const activeCategory = presentCategories.length > 1 && presentCategories.some((item) => item.id === category)
    ? category
    : "all";

  const filtered = useMemo(() => {
    if (!skills) return [] as SkillInfo[];
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (source === "updates" ? !s.update_available : source !== "all" && s.source !== source) return false;
      if (activeCategory !== "all" && effectiveCategory(s.name, s.category) !== activeCategory) return false;
      return !q || [s.name, skillTitle(s.name), s.description].some((text) => text.toLowerCase().includes(q));
    });
  }, [skills, query, activeCategory, source]);

  const loading = skills === null && !error;

  return (
    <SectionPage
      title="技能中心"
      compactAction
      description="管理个人技能、安装共享技能，在对话中输入 / 调用。"
      actions={
        <div className="flex flex-wrap gap-2">
        <button className="cortex-secondary" disabled={loading || !!error}
          onClick={() => setEditSkill({name: "", source: "custom", description: ""})}>新建技能</button>
        <button
          className="cortex-primary"
          disabled={loading || !!error}
          type="button"
          onClick={() => setUploadOpen(true)}
        >
          <ArrowUpFromLine aria-hidden className="size-4" />
          上传技能
        </button>
        </div>
      }
    >
      {loading ? (
        <div className={skillGrid} aria-busy="true" aria-label="正在加载技能">
          {Array.from({length: SKELETON_COUNT}, (_, i) => (
            <div className="cortex-panel space-y-4 p-5" key={i}>
              <Skeleton className="h-9 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-5 w-16" />
            </div>
          ))}
        </div>
      ) : error ? (
        <MarketEmpty title="加载失败" body={error} />
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <select aria-label="技能来源" className="border-border bg-background rounded-xl border px-3 py-2 text-sm"
              value={source} onChange={e => setSource(e.target.value)}>
              <option value="all">全部来源</option><option value="custom">我的技能</option>
              <option value="installed">已安装</option><option value="updates">有更新</option>
              <option value="builtin">内置技能</option><option value="shared">共享市场</option>
            </select>
            <CatalogSearch label="搜索技能名称或描述" query={query} onChange={setQuery} />
            {presentCategories.length > 1 && (
              <div role="group" aria-label="技能分类" className="grid w-full grid-cols-4 gap-1.5 @lg:flex @lg:w-auto @lg:flex-wrap @4xl:order-first">
                {[{id: "all", label: "全部"}, ...presentCategories].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="cortex-filter"
                    aria-pressed={activeCategory === item.id}
                    onClick={() => setCategory(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {notice && (
            <p
              role={notice.kind === "err" ? "alert" : "status"}
              className={`mb-4 wrap-anywhere rounded-xl px-4 py-3 text-sm ${notice.kind === "err" ? "bg-danger/10 text-danger" : "bg-[var(--cortex-tint)]"}`}
            >
              {notice.text}
            </p>
          )}

          {filtered.length ? (
            <ul className={skillGrid}>
              {filtered.map((skill) => {
                const actions = cardActions(skill);
                const categoryId = effectiveCategory(skill.name, skill.category);
                const Icon = SKILL_ICONS[categoryId];
                const title = skillTitle(skill.name);
                const shared = skill.source === "shared";

                return (
                  <li key={`${skill.source}:${skill.name}`} className="cortex-panel relative">
                    <SkillCard skill={skill}
                      className="group focus-visible:outline-accent flex h-full flex-col gap-3 rounded-[inherit] p-5 transition-colors hover:bg-[var(--cortex-tint)]"
                    >
                      <div className={`flex items-center gap-3 ${actions.length ? "pr-7" : ""}`}>
                        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--cortex-tint)] text-[var(--cortex-ink)]">
                          <Icon className="size-5" aria-hidden />
                        </span>
                        <div className="min-w-0">
                          <h2 className="group-hover:text-[var(--cortex-ink)] truncate font-semibold" title={title}>
                            {title === skill.name ? `/${skill.name}` : title}
                          </h2>
                          {title !== skill.name && (
                            <span className="text-muted block truncate font-mono text-xs" title={`/${skill.name}`}>/{skill.name}</span>
                          )}
                        </div>
                      </div>
                      <p className="text-muted line-clamp-3 wrap-anywhere text-sm leading-6">{skill.description}</p>
                      <div className="text-muted mt-auto flex flex-wrap items-center gap-2 pt-1 text-xs">
                        <span className="bg-default/60 rounded-md px-2 py-1">{skillCategoryLabel(categoryId)}</span>
                        {skill.source === "custom" && <span className="text-[var(--cortex-ink)]">我的</span>}
                        {skill.source === "installed" && <span>{skill.update_available ? "已安装，有更新" : "已安装"}</span>}
                        {skill.source === "shared" && (
                          <span className="truncate">共享{!skill.mine && skill.publisher ? ` · 来自 ${skill.publisher}` : ""}</span>
                        )}
                      </div>
                      {shared && <button type="button" className="cortex-secondary self-start" disabled={!!acting}
                        onClick={() => void runAction(skill, skill.mine ? "restore" : "install")}>
                        {skill.mine ? "取回技能" : "安装技能"}
                      </button>}
                    </SkillCard>
                    {actions.length > 0 && (
                      <Dropdown>
                        <Dropdown.Trigger
                          aria-label={`操作 /${skill.name}`}
                          className="text-muted hover:bg-default hover:text-foreground absolute top-4 right-3 grid size-9 cursor-pointer place-items-center rounded-lg"
                          isDisabled={acting !== null}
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
                    )}
                  </li>
                );
              })}
            </ul>
          ) : skills?.length ? (
            <MarketEmpty title="没有匹配的技能" body="换个关键词或分类再试试。">
              <button
                className="cortex-secondary mt-3"
                type="button"
                onClick={() => {
                  setSource("all");
                  setCategory("all");
                  setQuery("");
                }}
              >
                显示全部技能
              </button>
            </MarketEmpty>
          ) : (
            <MarketEmpty title="还没有技能" body="上传已有的技能文件，或在对话中让 Cortex 把常用流程保存为技能。" />
          )}
        </>
      )}

      {history && <SkillVersions skill={history} close={() => setHistory(null)} restored={() => {
        setNotice({kind: "ok", text: `已恢复 /${history.name}，恢复前的版本已保留`});
        setHistory(null);
        void refreshSkills();
      }} />}
      {uploadOpen ? (
        <SkillUploadDialog
          existing={skills ?? []}
          onClosed={() => setUploadOpen(false)}
          onUploaded={() => void refreshSkills()}
        />
      ) : null}
      {editSkill ? (
        <SkillEditDialog
          key={editSkill.name}
          skill={editSkill}
          existing={skills ?? []}
          onClosed={() => setEditSkill(null)}
          onSaved={(name) => {
            setNotice({kind: "ok", text: `已保存 /${name}`});
            void refreshSkills();
          }}
        />
      ) : null}
    </SectionPage>
  );
}

function SkillCard({skill, className, children}: {skill: SkillInfo; className: string; children: ReactNode}) {
  if (skill.source === "shared") return <div className={className}>{children}</div>;
  return <Link className={className} href={`/new?prompt=${encodeURIComponent(`/${skill.name} `)}`}>{children}</Link>;
}

function MarketEmpty({title, body, children}: {title: string; body: string; children?: ReactNode}) {
  return (
    <div className="cortex-panel text-muted flex flex-col items-center gap-2 px-4 py-14 text-center" role="status">
      <p className="text-foreground font-medium">{title}</p>
      <p className="max-w-xs text-sm leading-6">{body}</p>
      {children}
    </div>
  );
}
