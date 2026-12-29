import {ArrowUpRight, Plus} from "@gravity-ui/icons";
import {useEffect, useState} from "react";

import {connectorsApi, type Connector, type IssueSource, type Preview} from "../lib/connectors";
import {projectsApi, type Project} from "../lib/projects";

const field = "border-border bg-background mt-1.5 block w-full min-w-0 rounded-xl border px-3 py-2 text-sm";

export function SourceSummary({source}: {source: IssueSource}) {
  return <div className="bg-default mt-3 space-y-2 rounded-xl p-3 text-sm">
    <a href={source.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium wrap-anywhere hover:underline">
      {source.repository} <ArrowUpRight className="size-4 shrink-0" />
    </a>
    <p className="text-muted text-xs">GitHub Issues · {new Date(source.since).toLocaleString()} 至 {new Date(source.fetchedAt).toLocaleString()}</p>
    <p className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
      <span>更新 {source.updated}</span><span>新建 {source.created}</span><span>关闭 {source.closed}</span>
      <span>更新后仍开放 {source.openAmongUpdated}</span>
    </p>
    {!!source.issueNumbers?.length && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {source.issueNumbers.map(n => <a key={n} href={source.url + "/" + n} target="_blank" rel="noopener noreferrer"
        className="text-[var(--cortex-ink)] hover:underline">#{n}</a>)}
    </div>}
    {source.incomplete && <p className="text-warning-soft-foreground">统计不完整，已达到 5 页读取上限。</p>}
  </div>;
}

function IssuePreview({data}: {data: Preview}) {
  return <>
    <SourceSummary source={data} />
    <p className="text-muted mt-3 text-xs">{data.updated ? "最近更新的议题（最多 50 条）" : "近 7 天没有更新的议题"}</p>
    <ul className="divide-separator mt-1 max-h-64 divide-y overflow-auto">
      {data.issues.map(issue => <li key={issue.number}>
        <a href={issue.url} target="_blank" rel="noopener noreferrer" className="flex gap-2 py-2 hover:underline">
          <span className="text-muted shrink-0">{issue.state === "open" ? "开放" : "关闭"} #{issue.number}</span>
          <span className="wrap-anywhere">{issue.title}</span>
        </a>
      </li>)}
    </ul>
  </>;
}

export function Connectors({weekly}: {weekly: (item: Connector) => void}) {
  const [items, setItems] = useState<Connector[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [adding, setAdding] = useState(false);
  const [preview, setPreview] = useState<{id: string; data: Preview}>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let cancelled = false;
    Promise.all([connectorsApi.list(), projectsApi.list()]).then(([rows, scopes]) => {
      if (!cancelled) { setItems(rows); setProjects(scopes); }
    }).catch(() => { if (!cancelled) setError("加载连接或工作空间失败，请刷新页面"); });
    return () => { cancelled = true; };
  }, []);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "请求失败");
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-muted">只读连接 GitHub Issues，用最近 7 天更新的议题生成研发周报。</p>
      {!adding && <button className="cortex-primary" disabled={busy || !items} onClick={() => setAdding(true)}><Plus />连接仓库</button>}
    </div>
    {adding && <form className="cortex-panel grid gap-4 p-5 @lg:grid-cols-2" onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      void perform(async () => {
        const result = await connectorsApi.connect(String(form.get("repo")).trim(), String(form.get("project")) || null, String(form.get("token")));
        setAdding(false);
        setPreview({id: result.id, data: result.preview});
        setItems(await connectorsApi.list());
      });
    }}>
      <label>GitHub 仓库<input className={field} name="repo" placeholder="owner/repository" required maxLength={140} /></label>
      <label>授权范围<select name="project" className={field}>
        <option value="">个人工作区</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <label className="col-span-full">访问令牌（可选）<input name="token" type="password" autoComplete="off" className={field} placeholder="公开仓库可留空" /></label>
      <p className="text-muted col-span-full leading-6">私有仓库请提供仅限该仓库的细粒度令牌，Issues 权限选只读。预览不会调用模型。运行计划时，议题标题、状态、时间和链接会发送至所选模型，不读取评论或向仓库写入。</p>
      <div className="col-span-full flex justify-end gap-2">
        <button type="button" className="cortex-secondary" disabled={busy} onClick={() => {setAdding(false); setError("");}}>取消</button>
        <button className="cortex-primary" disabled={busy}>{busy ? "连接中…" : "验证并连接"}</button>
      </div>
    </form>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!items && !error && <p>正在加载数据源…</p>}
    {!adding && items?.length === 0 && <div className="cortex-panel px-4 py-16 text-center">
      <h2 className="text-base font-medium">尚未连接仓库</h2>
      <p className="text-muted mt-2">连接后可预览议题，也可以为个人工作区或项目安排周报。</p>
    </div>}
    {items?.map(item => <section key={item.id} className="cortex-panel p-5">
      <h2 className="font-medium wrap-anywhere">GitHub · {item.repository}</h2>
      <p className="text-muted mt-2">{item.projectId ? projects.find(p => p.id === item.projectId)?.name ?? "项目空间" : "个人工作区"} · {item.authenticated ? "令牌授权" : "公开访问"} · {item.plans} 个关联计划</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button className="cortex-secondary" disabled={busy} onClick={() => weekly(item)}>创建研发周报</button>
        <button className="cortex-secondary" disabled={busy} onClick={() => perform(async () =>
          setPreview({id: item.id, data: await connectorsApi.preview(item.id)}))}>{preview?.id === item.id ? "刷新预览" : "预览议题"}</button>
        <button className="text-danger px-2" disabled={busy} onClick={() => {
          if (!confirm("撤销 " + item.repository + " 的连接并暂停关联计划？历史报告将保留，已发送给模型的数据无法撤回。")) return;
          void perform(async () => {
            const result = await connectorsApi.revoke(item.id);
            setItems(rows => rows?.filter(row => row.id !== item.id) ?? null);
            setPreview(undefined);
            setNotice("连接已撤销，关联计划已暂停（" + result.paused + " 个）。");
          });
        }}>撤销连接</button>
      </div>
      {preview?.id === item.id && <IssuePreview data={preview.data} />}
    </section>)}
  </div>;
}
