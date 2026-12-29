"use client";

import {Calendar, ChevronRight, FileText, Mug, PencilToLine, Persons, Rocket, ScalesBalanced, Terminal} from "@gravity-ui/icons";
import Link from "next/link";
import {useState} from "react";

import {CatalogSearch} from "../components/catalog-search";
import {SectionPage} from "../components/section-page";
import {LIBRARY_ITEMS} from "../data/chat";

const TEMPLATE_ICONS: Record<string, typeof FileText> = {
  "lib-pro-ai-showcase": Terminal,
  "lib-quick-dinners": Mug,
  "lib-launch-plan": Rocket,
  "lib-homepage-copy": PencilToLine,
  "lib-weekly-status": Calendar,
  "lib-one-on-ones": Persons,
  "lib-pricing-models": ScalesBalanced,
};

export interface LibraryPageProps {
  basePath?: string;
}

export function LibraryPage({basePath = ""}: LibraryPageProps) {
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  const items = LIBRARY_ITEMS.filter((item) =>
    [item.title, item.description, item.prompt, ...item.tags].some((text) => text.toLowerCase().includes(keyword)),
  );

  return (
    <SectionPage
      title="提示词模板"
      description="选择一个模板，在新对话中编辑并发送。"
      actions={<CatalogSearch label="搜索模板或标签" query={query} onChange={setQuery} />}
    >
      {items.length ? (
        <ul className="divide-separator border-separator divide-y border-y">
          {items.map((item) => {
            const Icon = TEMPLATE_ICONS[item.id] ?? FileText;
            return (
              <li key={item.id}>
                <Link
                  className="group hover:bg-surface-secondary focus-visible:outline-accent flex items-start gap-3 py-4 outline-offset-[-3px] transition-colors @lg:items-center @lg:gap-4 @lg:px-3 @lg:py-5"
                  href={`${basePath}/new?prompt=${encodeURIComponent(item.prompt)}`}
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-surface-secondary text-muted group-hover:text-accent @lg:size-10">
                    <Icon aria-hidden className="size-5" />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-2 @3xl:flex-row @3xl:items-center @3xl:gap-5">
                    <div className="min-w-0 flex-1">
                      <h2 className="group-hover:text-[var(--cortex-ink)] font-semibold">{item.title}</h2>
                      <p className="text-muted mt-1 text-sm leading-6">{item.description}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      {item.tags.map((tag) => (
                        <span key={tag} className="text-muted rounded-md bg-surface-secondary px-2 py-1">{tag}</span>
                      ))}
                      <span className="text-muted ml-auto @3xl:ml-4 @3xl:w-14 @3xl:text-right">{item.updatedAt}</span>
                    </div>
                  </div>
                  <ChevronRight aria-hidden className="text-muted group-hover:text-[var(--cortex-ink)] mt-1 size-4 shrink-0 @lg:mt-0" />
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="cortex-panel px-4 py-14 text-center" role="status">
          <p className="font-medium">没有匹配的模板</p>
          <button className="cortex-secondary mt-4" type="button" onClick={() => setQuery("")}>显示全部模板</button>
        </div>
      )}
    </SectionPage>
  );
}
