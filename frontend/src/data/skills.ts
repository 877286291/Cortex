/**
 * Display metadata for the skill market (Explore page).
 *
 * The backend only ships `{name, description, source}` (see `skillsApi.list()`);
 * the display name + category that structure the market are assigned here, on
 * the frontend. Known skills get a tailored name/category; anything else
 * (user-created skills, future builtins) falls back to a neutral default so
 * the market never breaks when a new skill appears.
 */

export type SkillCategory =
  | "creative"
  | "research"
  | "writing"
  | "productivity"
  | "language"
  | "engineering"
  | "other";

export interface SkillCategoryDef {
  id: SkillCategory;
  label: string;
}

/** Fixed display order for the filter chips (only chips with ≥1 skill render). */
export const SKILL_CATEGORIES: readonly SkillCategoryDef[] = [
  {id: "creative", label: "创意"},
  {id: "research", label: "研究"},
  {id: "writing", label: "写作"},
  {id: "productivity", label: "效率"},
  {id: "language", label: "语言"},
  {id: "engineering", label: "工程"},
  {id: "other", label: "其他"},
] as const;

export interface SkillMeta {
  category: SkillCategory;
  /** Friendly display name (skills are keyed by their English command name). */
  title?: string;
}

/** Tailored look for the shipped builtin skills. */
const KNOWN_SKILLS: Record<string, SkillMeta> = {
  brainstorm: {category: "creative", title: "头脑风暴"},
  "deep-research": {category: "research", title: "深度研究"},
  "write-report": {category: "writing", title: "撰写报告"},
  summarize: {category: "productivity", title: "内容摘要"},
  translate: {category: "language", title: "翻译"},
  "code-review": {category: "engineering", title: "代码审查"},
};

/** Fallback for user-created / unrecognized skills. */
export const DEFAULT_SKILL_META: SkillMeta = {
  category: "other",
};

/** Category for a skill by name (neutral default when unknown). */
export function skillMeta(name: string): SkillMeta {
  return KNOWN_SKILLS[name] ?? DEFAULT_SKILL_META;
}

/** True when a raw frontmatter value is one of the known category ids. */
export function isKnownCategory(id: string | null | undefined): id is SkillCategory {
  return !!id && SKILL_CATEGORIES.some((c) => c.id === id);
}

/** Effective category: the skill's frontmatter value when valid, else the
 * name-based default (so old skills without a category keep their look). */
export function effectiveCategory(name: string, category?: string | null): SkillCategory {
  return isKnownCategory(category) ? category : skillMeta(name).category;
}

const CATEGORY_LABEL = new Map(SKILL_CATEGORIES.map((c) => [c.id, c.label]));

/** Chinese label for a category id (unknown ids render as 其他). */
export function skillCategoryLabel(id: SkillCategory): string {
  return CATEGORY_LABEL.get(id) ?? "其他";
}

/** Friendly display name for a skill (falls back to the raw command name). */
export function skillTitle(name: string): string {
  return KNOWN_SKILLS[name]?.title ?? name;
}
