import {ArrowUpRight, Plus} from "@gravity-ui/icons";
import {useEffect, useState} from "react";

import {connectorsApi, sourceLabels, type Connector, type ConnectorKind, type IssuePreviewData,
  type IssueSource, type Preview, type TablePreviewData, type TableSource} from "../lib/connectors";
import {projectsApi, type Project} from "../lib/projects";

const field = "border-border bg-background mt-1.5 block w-full min-w-0 rounded-xl border px-3 py-2 text-sm";

export function SourceSummary({source}: {source: IssueSource | TableSource}) {
  if ("rowCount" in source) return <div className="bg-default mt-3 space-y-2 rounded-xl p-3 text-sm">
    <p className="font-medium wrap-anywhere">{sourceLabels[source.kind]} · {source.name}</p>
    <p className="text-muted text-xs wrap-anywhere">{source.url}{source.path && " · " + source.path}</p>
    <p className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
      <span>{source.rowCount} 行 × {source.columnCount} 列</span>
      <span>样本 {source.sampleCount} 行{source.clipped && "（长文本已截短）"}</span>
    </p>
    <p className="text-muted text-xs">读取于 {new Date(source.fetchedAt).toLocaleString()} · <span title={source.digest}>指纹 {source.digest.slice(0, 12)}</span></p>
  </div>;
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

function IssuePreview({data}: {data: IssuePreviewData}) {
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

function TablePreview({data}: {data: TablePreviewData}) {
  return <>
    <SourceSummary source={data} />
    <details className="mt-3" open>
      <summary className="cursor-pointer font-medium">全表统计</summary>
      <div className="mt-2 max-h-60 overflow-auto">
        <table className="w-full text-right text-xs whitespace-nowrap tabular-nums">
          <thead className="bg-surface sticky top-0"><tr>
            <th className="p-2 text-left">字段</th>
            {["缺失", "合计", "最小", "最大"].map(label => <th key={label} className="p-2">{label}</th>)}
          </tr></thead>
          <tbody className="divide-separator divide-y">{data.columns.map(col => <tr key={col.name}>
            <th className="p-2 text-left font-normal">{col.name}</th><td className="p-2">{col.missing}</td>
            <td className="p-2">{col.sum ?? "—"}</td><td className="p-2">{col.min ?? "—"}</td><td className="p-2">{col.max ?? "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
    <details className="mt-3">
      <summary className="cursor-pointer font-medium">数据预览 · 前 {data.sampleCount} 行</summary>
      <div className="mt-2 max-h-72 overflow-auto">
        <table className="w-full text-left text-xs">
          <thead className="bg-surface sticky top-0"><tr>{data.columns.map(col =>
            <th key={col.name} className="p-2 whitespace-nowrap">{col.name}</th>)}</tr></thead>
          <tbody className="divide-separator divide-y">{data.rows.map((row, index) => <tr key={index}>
            {row.map((cell, i) => <td key={data.columns[i].name} className="p-2 align-top">
              <div className="w-max max-w-56 wrap-anywhere">{cell || <span className="text-muted">—</span>}</div>
            </td>)}
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </>;
}

export function Connectors({weekly}: {weekly: (item: Connector) => void}) {
  const [items, setItems] = useState<Connector[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [kind, setKind] = useState<ConnectorKind>("github");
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
      <p className="text-muted">连接 GitHub Issues、在线 CSV 或 JSON，预览数据并安排定时报表。</p>
      {!adding && <button className="cortex-primary" disabled={busy || !items} onClick={() => setAdding(true)}><Plus />连接数据源</button>}
    </div>
    {adding && <form className="cortex-panel grid gap-4 p-5 @lg:grid-cols-2" onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      void perform(async () => {
        const projectId = String(form.get("project")) || null;
        const token = String(form.get("token"));
        const result = kind === "github"
          ? await connectorsApi.connect(String(form.get("repo")).trim(), projectId, token)
          : await connectorsApi.connectTable({kind, name: String(form.get("name")), url: String(form.get("url")),
              path: String(form.get("path") ?? ""), projectId, token});
        setAdding(false);
        setPreview({id: result.id, data: result.preview});
        setItems(await connectorsApi.list());
      });
    }}>
      <div className="col-span-full flex flex-wrap gap-2" role="group" aria-label="选择数据源类型">
        {(Object.keys(sourceLabels) as ConnectorKind[]).map(key => <button key={key} type="button" disabled={busy}
          className="cortex-filter" aria-pressed={key === kind} onClick={() => {setKind(key); setError("");}}>
          {key === "github" ? "GitHub Issues" : sourceLabels[key]}
        </button>)}
      </div>
      {kind === "github" ? <label>GitHub 仓库<input className={field} name="repo" placeholder="owner/repository" required maxLength={140} /></label>
        : <label>数据源名称<input className={field} name="name" placeholder="例如，销售明细" required maxLength={80} /></label>}
      <label>授权范围<select name="project" className={field}>
        <option value="">个人工作区</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      {kind !== "github" && <>
        <label className="col-span-full">数据地址<input className={field} name="url" type="url" required maxLength={2048}
          placeholder={"https://example.com/data." + kind} /></label>
        {kind === "json" && <label className="col-span-full">数组路径（可选）<input className={field} name="path"
          placeholder="例如 data.items，顶层为数组时留空" maxLength={200} /></label>}
        <p className="text-muted col-span-full text-xs leading-5">使用公网 HTTPS 直链，地址会保存，请勿在链接中包含密钥。
          {kind === "csv" ? "首行需为表头，以逗号分隔。" : "每条记录需为 JSON 对象。"}
          支持 UTF-8，最大 2 MiB、10000 行、50 列。</p>
      </>}
      <label className="col-span-full">{kind === "github" ? "访问令牌" : "Bearer 令牌"}（可选）
        <input key={kind} name="token" type="password" autoComplete="off" className={field} placeholder="公开数据源可留空" />
      </label>
      <p className="text-muted col-span-full leading-6">预览不会调用模型。
        {kind === "github" ? "私有仓库请使用仅限该仓库、Issues 只读的细粒度令牌。运行计划时，议题标题、状态、时间和链接会发送至所选模型。"
          : "运行计划时，所选模型将收到来源信息、全表统计和最多 20 行样本。请先确认数据可供模型处理。"}
      </p>
      <div className="col-span-full flex justify-end gap-2">
        <button type="button" className="cortex-secondary" disabled={busy} onClick={() => {setAdding(false); setError("");}}>取消</button>
        <button className="cortex-primary" disabled={busy}>{busy ? "连接中…" : "验证并连接"}</button>
      </div>
    </form>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!items && !error && <p>正在加载数据源…</p>}
    {!adding && items?.length === 0 && <div className="cortex-panel px-4 py-16 text-center">
      <h2 className="text-base font-medium">尚未连接数据源</h2>
      <p className="text-muted mt-2">连接后可预览数据，为个人工作区或项目安排报表。</p>
    </div>}
    {items?.map(item => <section key={item.id} className="cortex-panel min-w-0 p-5">
      <h2 className="font-medium wrap-anywhere">{sourceLabels[item.kind]} · {item.name}</h2>
      <p className="text-muted mt-2">{item.projectId ? projects.find(p => p.id === item.projectId)?.name ?? "项目空间" : "个人工作区"} · {item.authenticated ? "令牌授权" : "公开访问"} · {item.plans} 个关联计划</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button className="cortex-secondary" disabled={busy} onClick={() => weekly(item)}>{item.kind === "github" ? "创建研发周报" : "创建定时报表"}</button>
        <button className="cortex-secondary" disabled={busy} onClick={() => perform(async () => {
          setPreview(undefined);
          setPreview({id: item.id, data: await connectorsApi.preview(item.id)});
        })}>{preview?.id === item.id ? "刷新预览" : "预览数据"}</button>
        <button className="text-danger px-2" disabled={busy} onClick={() => {
          if (!confirm("撤销 " + item.name + " 的连接并暂停关联计划？历史报告将保留，已发送给模型的数据无法撤回。")) return;
          void perform(async () => {
            const result = await connectorsApi.revoke(item.id);
            setItems(rows => rows?.filter(row => row.id !== item.id) ?? null);
            setPreview(undefined);
            setNotice("连接已撤销，关联计划已暂停（" + result.paused + " 个）。");
          });
        }}>撤销连接</button>
      </div>
      {preview?.id === item.id && ("rows" in preview.data ? <TablePreview data={preview.data} /> : <IssuePreview data={preview.data} />)}
    </section>)}
  </div>;
}
