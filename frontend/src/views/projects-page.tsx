"use client";

import {
  Archive, ArrowDownToLine, ArrowLeft, ArrowRotateRight, ArrowUpFromLine, BookOpen, Bookmark,
  ChevronRight, Comment, FileText, Folder, FolderOpen, Magnifier, Pencil, Plus, TrashBin,
} from "@gravity-ui/icons";
import {useAppLayout} from "@heroui-pro/react";
import Link from "next/link";
import {useRouter} from "next/navigation";
import {useEffect, useRef, useState} from "react";

import {CatalogSearch} from "../components/catalog-search";
import {SectionPage} from "../components/section-page";
import {workspaceApi} from "../lib/api";
import {FILE_RESTORED} from "../lib/artifacts";
import {artifactPage, currentProject, knowledgeApi, type Knowledge, type SearchResult, projectsApi, type Project} from "../lib/projects";
import {relativeTime} from "../lib/threads";

const primary = "cortex-primary";
const secondary = "cortex-secondary";
const fileAction = "cortex-secondary @max-lg:flex-1 @max-lg:flex-col @max-lg:gap-1 @max-lg:px-1.5";
const quiet = "text-muted hover:bg-default hover:text-foreground inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-2 text-sm transition-colors disabled:opacity-50";
const field = "border-border bg-background focus:border-[var(--cortex-ink)] focus:ring-[var(--cortex-tint)] w-full rounded-xl border px-3 py-2 text-sm font-normal outline-none focus:ring-2";
const sectionHeading = "flex items-center gap-2 text-base font-semibold [&>svg]:text-[var(--cortex-ink)]";
const failure = (err: unknown) => err instanceof Error ? err.message : "请求失败，请重试";

function ProjectForm({item, close, saved}: {item?: Project; close: () => void; saved: (project: Project) => void}) {
  const [name, setName] = useState(item?.name ?? "");
  const [notes, setNotes] = useState(item?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <form className="cortex-panel mb-5 space-y-4 p-4 @lg:p-6" onSubmit={async (e) => {
      e.preventDefault();
      if (!name.trim() || saving) return;
      setSaving(true);
      try {
        saved(await projectsApi.save(name.trim(), notes, item));
      } catch (err) {
        setError(failure(err));
        setSaving(false);
      }
    }}>
      <label className="grid gap-2 text-sm font-medium">项目名称
        <input autoFocus required maxLength={60} className={field} value={name} placeholder="例如，产品周报" onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="grid gap-2 text-sm font-medium">共享说明
        <textarea rows={4} maxLength={6000} className={field} value={notes} placeholder="写下目标、背景或交付要求，项目内每次对话都会读取。"
          onChange={(e) => setNotes(e.target.value)} />
      </label>
      {error && <p role="alert" className="text-danger text-sm">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={secondary} onClick={close} disabled={saving}>取消</button>
        <button className={primary} disabled={!name.trim() || saving}>{item ? "保存修改" : "创建项目"}</button>
      </div>
    </form>
  );
}

export function ProjectsPage() {
  const router = useRouter();
  const [items, setItems] = useState<Project[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    projectsApi.list().then((rows) => {if (active) setItems(rows);})
      .catch((err) => {if (active) setError(failure(err));});
    return () => {active = false;};
  }, []);
  const visible = items?.filter((p) => p.archived === archived && p.name.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <SectionPage
      title="项目空间"
      compactAction
      description="同一项目中的会话共享文件、说明和记忆。"
      actions={!creating && <button className={primary} onClick={() => setCreating(true)}><Plus />新建项目</button>}
    >
      <div>
        {creating && <ProjectForm close={() => setCreating(false)} saved={(p) => router.push("/projects/" + p.id)} />}
        <div className="mb-5 flex flex-col gap-3 @lg:flex-row @lg:items-center @lg:justify-between">
          <div role="group" aria-label="项目状态" className="flex flex-wrap gap-1">
            {[false, true].map((value) => (
              <button key={String(value)} aria-pressed={archived === value} className="cortex-filter"
                onClick={() => setArchived(value)}>
                {value ? "已归档" : "进行中"}
                {items && <span className="text-xs tabular-nums">{items.filter((p) => p.archived === value).length}</span>}
              </button>
            ))}
          </div>
          <CatalogSearch label="搜索项目" query={query} onChange={setQuery} />
        </div>
        {error && <p role="alert" className="text-danger py-4">{error}</p>}
        {!items && !error && <p className="text-muted py-8">正在加载项目…</p>}
        {visible?.length === 0 && !creating && (
          <div className="cortex-panel flex flex-col items-center gap-3 px-4 py-16 text-center">
            <FolderOpen className="size-9 text-[var(--cortex-ink)]" />
            <h2 className="font-medium">{query ? "没有匹配的项目" : archived ? "暂无归档项目" : "还没有进行中的项目"}</h2>
            {query ? <button onClick={() => setQuery("")} className={secondary}>清除搜索</button>
              : archived ? <p className="text-muted text-sm">归档后仍可查看项目文件和会话。</p>
              : <button onClick={() => setCreating(true)} className={secondary}>创建第一个项目</button>}
          </div>
        )}
        <ul className="grid grid-cols-1 gap-4 @xl:grid-cols-2 @4xl:grid-cols-3">
          {visible?.map((p) => (
            <li key={p.id} className="min-w-0">
              <Link className="cortex-panel group flex h-full flex-col gap-3 p-5 transition-colors hover:border-[var(--cortex-ink)]" href={"/projects/" + p.id}>
                <div className="flex items-center gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cortex-tint)] text-[var(--cortex-ink)]">
                    {p.archived ? <Archive className="size-5" /> : <Folder className="size-5" />}
                  </span>
                  <h2 className="min-w-0 flex-1 truncate font-semibold" title={p.name}>{p.name}</h2>
                  <ChevronRight className="text-muted shrink-0 group-hover:text-[var(--cortex-ink)]" />
                </div>
                <p className="text-muted line-clamp-2 min-h-12 text-sm leading-6 wrap-anywhere">{p.notes || p.threads[0]?.title || "暂无说明"}</p>
                <div className="text-muted mt-auto flex flex-wrap items-center gap-1.5 text-xs">
                  <Comment aria-hidden />{p.threads.length} 个会话
                  <span className="ml-auto">{relativeTime(p.updatedAt)}</span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </SectionPage>
  );
}

export function ProjectPage({id}: {id: string}) {
  const layout = useAppLayout();
  const router = useRouter();
  const picker = useRef<HTMLInputElement>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    projectsApi.get(id).then((data) => {if (active) setProject(data);})
      .catch((err) => {if (active) setError(failure(err));});
    return () => {active = false;};
  }, [id]);

  async function action(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (err) {
      setError(failure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SectionPage
      beforeTitle={
        <Link href="/projects" className="text-muted inline-flex items-center gap-1.5 text-sm hover:text-[var(--cortex-ink)]">
          <ArrowLeft />全部项目
        </Link>
      }
      title={<span className="wrap-anywhere">{project?.name ?? "项目空间"}</span>}
      description={project && !editing && (
        <span className="block max-h-64 overflow-auto leading-6 wrap-anywhere whitespace-pre-wrap">
          {project.notes || "添加共享说明，让每次对话都了解项目背景。"}
        </span>
      )}
      actions={project && (
        <div className="flex flex-wrap gap-2">
          <button className={secondary} disabled={busy || editing} onClick={() => setEditing(true)}><Pencil />编辑</button>
          <button className={primary} disabled={busy || editing} onClick={() => void action(async () => {
            const thread = await projectsApi.createThread(id);
            router.push("/" + thread.id);
          })}><Plus />新建会话</button>
        </div>
      )}
    >
      <div>
        {error && <p role="alert" className="text-danger mb-4">{error}</p>}
        {notice && <p role="status" className="mb-4 text-sm text-[var(--cortex-ink)]">{notice}</p>}
        {!project && !error && <p className="text-muted py-8">正在加载项目…</p>}
        {project && <>
          {editing && <ProjectForm item={project} close={() => setEditing(false)} saved={(data) => {
            setProject({...data, facts: project.facts});
            setEditing(false);
          }} />}
          <div className="mb-6 flex flex-wrap gap-2">
            <button className={fileAction} onClick={() => layout?.setAsideOpen(true)}><Folder />项目文件</button>
            <input hidden type="file" multiple ref={picker} onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (!files.length) return;
              void action(async () => {
                const result = await workspaceApi.uploadFiles(files.map((file) => ({file, relPath: file.name})), "uploads", id);
                if (currentProject() !== id) return;
                setNotice("已上传 " + result.count + " 个文件到 uploads");
                window.dispatchEvent(new Event(FILE_RESTORED));
                layout?.setAsideOpen(true);
              });
            }} />
            <button disabled={busy} className={fileAction} onClick={() => picker.current?.click()}><ArrowUpFromLine />上传文件</button>
            <Link className={fileAction} href={artifactPage(id)}><Archive />项目成果</Link>
          </div>
          <ProjectKnowledge key={id} id={id} />
          <h2 className={sectionHeading}><Comment />项目会话<span className="text-muted text-sm font-normal">{project.threads.length}</span></h2>
          {!project.threads.length && <p className="text-muted mt-2 text-sm">新建会话后，可以用 @ 引用项目文件。</p>}
          <ul className="divide-border mt-2 divide-y">
            {project.threads.map((thread) => (
              <li key={thread.id} className="flex items-center"><Link href={"/" + thread.id} className="hover:bg-default/50 flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-4">
                <Comment className="text-muted shrink-0" />
                <span className="min-w-0 flex-1 truncate text-sm">{thread.title}</span>
                <span className="text-muted shrink-0 text-xs">{relativeTime(thread.updatedAt)}</span>
              </Link>
                <button className={quiet + " enabled:hover:text-danger"} disabled={busy} aria-label={"删除会话 " + thread.title} onClick={() => {
                  if (!window.confirm("删除会话「" + thread.title + "」及其任务记录？项目文件和记忆将保留。")) return;
                  void action(async () => {
                    await workspaceApi.deleteThread(thread.id);
                    setProject(await projectsApi.get(id));
                  });
                }}><TrashBin /></button>
              </li>
            ))}
          </ul>
          <h2 className={sectionHeading + " border-border mt-6 border-t pt-6"}><Bookmark />项目记忆</h2>
          {project.facts?.length ? <dl className="mt-3 space-y-2 text-sm">{project.facts.map((fact) => (
            <div className="grid gap-1 wrap-anywhere @lg:grid-cols-[minmax(8rem,25%)_1fr] @lg:gap-4" key={fact.key}><dt className="text-muted">{fact.key}</dt><dd>{fact.value}</dd></div>
          ))}</dl> : <p className="text-muted mt-2 text-sm">在会话中告诉 Agent 需要记住的偏好或决定，保存后会在这里显示。</p>}
          <button className={quiet + " mt-10"} disabled={busy || editing} onClick={() => void action(async () => {
            const updated = await projectsApi.save(project.name, project.notes, {...project, archived: !project.archived});
            setProject({...updated, facts: project.facts});
            setNotice(updated.archived ? "已移到归档列表，文件与会话均已保留" : "已恢复到进行中列表");
          })}><Archive />{project.archived ? "取消归档" : "归档项目"}</button>
        </>}
      </div>
    </SectionPage>
  );
}

function ProjectKnowledge({id}: {id: string}) {
  const [data, setData] = useState<Knowledge>();
  const [results, setResults] = useState<SearchResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const generation = useRef(0);
  const inFlight = useRef(false);
  const api = knowledgeApi(id);

  useEffect(() => {
    function refresh() {
      if (inFlight.current) return;
      const version = ++generation.current;
      setResults(undefined);
      setBusy(false);
      setError("");
      knowledgeApi(id).list().then((value) => {
        if (version === generation.current) setData(value);
      }).catch((err) => {
        if (version === generation.current) setError(failure(err));
      });
    }
    refresh();
    window.addEventListener(FILE_RESTORED, refresh);
    return () => {
      window.removeEventListener(FILE_RESTORED, refresh);
    };
  }, [id]);

  async function perform(operation: "index" | "remove" | "search", value: string) {
    inFlight.current = true;
    const version = ++generation.current;
    setBusy(true);
    setResults(undefined);
    setError("");
    try {
      if (operation === "search") {
        const result = await api.search(value);
        if (version === generation.current) setResults(result);
      } else {
        await api[operation](value);
        const next = await api.list();
        if (version === generation.current) setData(next);
      }
    } catch (err) {
      if (version === generation.current) setError(failure(err));
    } finally {
      inFlight.current = false;
      if (version === generation.current) setBusy(false);
    }
  }

  const path = data?.candidates.includes(selected) ? selected : "";
  return (
    <section className="cortex-panel mb-7 p-4 text-sm @lg:px-6 @lg:py-5" aria-busy={busy}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className={sectionHeading}><BookOpen />项目知识库{data && <span className="text-muted text-sm font-normal">{data.documents.length}</span>}</h2>
        {data && <span className="text-muted text-xs">{data.semantic ? "语义与关键词检索" : "本地关键词检索"}</span>}
        <button className={quiet + " ml-auto"} disabled={busy} onClick={() => window.dispatchEvent(new Event(FILE_RESTORED))}><ArrowRotateRight />刷新</button>
      </div>
      <p className="text-muted mt-2">从项目文件添加 PDF、DOCX、MD、TXT、CSV 或 JSON，供项目会话检索和引用。</p>
      {data?.semantic && <p className="text-muted mt-1">添加的文档内容和查询将发送到已配置的向量服务。</p>}
      {!!data?.candidates.length && <div className="mt-4 flex flex-col gap-2 @md:flex-row @md:items-center">
        <select className={field + " min-w-0 @md:flex-1"} aria-label="选择项目文件" value={path} onChange={e => setSelected(e.target.value)}>
          <option value="">选择项目文件</option>
          {data.candidates.map(file => <option key={file} value={file}>{file}</option>)}
        </select>
        <button className={primary} disabled={busy || !path} onClick={() => perform("index", path)}>添加到知识库</button>
      </div>}
      {data?.documents.map(doc => (
        <div key={doc.path} className="border-border mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-t pt-3">
          <span className="mr-auto flex min-w-0 items-start gap-2 wrap-anywhere">
            <FileText className="mt-0.5 shrink-0 text-[var(--cortex-ink)]" />{doc.path}
          </span>
          <span className="text-muted text-xs">{doc.missing ? "原文件已移除" : doc.stale ? "待更新" : doc.count + " 个片段"}</span>
          {doc.stale && !doc.missing && <button className={quiet} disabled={busy} onClick={() => perform("index", doc.path)}>重新索引</button>}
          <button className={quiet} disabled={busy} onClick={() => perform("remove", doc.path)} title="仅移除索引，保留原文件">移除</button>
        </div>
      ))}
      {!!data?.documents.length && <form className="mt-3 flex items-center gap-2" onSubmit={e => {
        e.preventDefault();
        if (query.trim() && !busy) void perform("search", query.trim());
      }}>
        <input className={field + " min-w-0 flex-1"} aria-label="检索项目知识库" placeholder="检索项目资料，查看原文…" maxLength={500}
          value={query} disabled={busy} onChange={e => {setQuery(e.target.value); setResults(undefined);}} />
        <button className={secondary} disabled={busy || !query.trim()}><Magnifier />检索</button>
      </form>}
      {busy && <p role="status" className="text-muted mt-3">处理中…</p>}
      {error && <p role="alert" className="text-danger mt-3">{error}</p>}
      {results?.degraded && <p className="text-muted mt-3">向量服务不可用，本次仅使用关键词检索。</p>}
      {results && !results.hits.length && <p className="text-muted mt-3">未找到匹配片段，试试其他关键词或更新索引。</p>}
      {results?.hits.map(hit => <article key={hit.path + hit.location} className="mt-4 border-l-2 border-[var(--cortex-ink)] pl-3">
        <a className="inline-flex items-start gap-1.5 wrap-anywhere text-[var(--cortex-ink)] hover:underline" download href={hit.url}>
          <ArrowDownToLine className="mt-0.5 shrink-0" />{hit.path} · {hit.location}
        </a>
        <p className="mt-1 max-h-48 overflow-auto leading-6 break-words whitespace-pre-wrap">{hit.text}</p>
      </article>)}
    </section>
  );
}
