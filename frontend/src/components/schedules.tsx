import {Clock, Plus} from "@gravity-ui/icons";
import {useEffect, useRef, useState} from "react";

import {LIBRARY_ITEMS} from "../data/chat";
import {connectorsApi, sourceLabels, type ConnectorKind, type Connector} from "../lib/connectors";
import {projectsApi, type Project} from "../lib/projects";
import {BudgetFields, budgetFrom} from "./task-settings";
import {taskLabels, type Budget, type Task} from "../lib/tasks";
import {ScheduleRuns} from "./schedule-runs";

const frequencies = {daily: "每天", weekdays: "周一至周五", weekly: "每周", once: "仅一次", change: "变化时触发"};
const events = {change: "任意变化", created: "文件出现", modified: "内容更新", deleted: "文件删除"};
const days = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
type Spec = {
  name: string;
  prompt: string;
  projectId: string | null;
  connectorId?: string | null;
  frequency: keyof typeof frequencies;
  budget?: Budget | null;
  intervalMinutes?: number;
  watchPath?: string | null;
  watchEvent?: keyof typeof events;
  dayOfWeek: number;
  date: string | null;
  at: string;
  timezone: string;
};
type Plan = {
  id: string;
  spec: Spec;
  connectorName: string | null;
  connectorKind: ConnectorKind;
  enabled: boolean;
  checkedAt?: number;
  watchError?: string;
  baseline?: boolean;
  pending: boolean;
  busy: boolean;
  nextAt: number | null;
  lastAt: number | null;
  lastStatus: Task["status"] | null;
};

async function request(path = "", method = "GET", spec?: Spec) {
  const response = await fetch("/agent/schedules" + path, {
    method, cache: "no-store", headers: {"Content-Type": "application/json"},
    body: spec && JSON.stringify(spec),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "请检查定时任务的输入内容");
  return data;
}

const field = "border-border bg-background mt-1.5 block w-full min-w-0 rounded-xl border px-3 py-2 text-sm";
const zones = Array.from(new Set(["UTC", "Asia/Shanghai", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]));

function Editor({plan, projects, connections, weekly, close}: {
  connections: Connector[]; weekly?: Connector;
  plan: Plan | null; projects: Project[]; close: (saved: boolean) => void;
}) {
  const table = weekly && weekly.kind !== "github";
  const [spec, set] = useState<Spec>(() => plan?.spec ?? {
    name: weekly ? (weekly.name + (table ? " 数据报表" : " 研发周报")).slice(0, 80) : "",
    prompt: table ? "请根据在线表格生成中文业务报表。列出数据来源、读取时间、行列数、缺失情况和关键数值指标。区分全表统计与样本观察，标识符不作合计，缺少依据时不要推断趋势。"
      : weekly ? "根据已提供的 GitHub Issues 数据生成中文研发周报。列出统计周期、新建与关闭数量、关键进展、仍开放的重点议题和建议跟进事项，附议题原始链接。区分事实与建议，说明数据覆盖范围。议题关闭不代表已修复，不要推断解决原因。" : "",
    projectId: weekly?.projectId ?? null, connectorId: weekly?.id ?? null,
    frequency: weekly ? "weekly" : "daily", dayOfWeek: weekly ? 4 : 0, date: null, at: weekly ? "17:00" : "09:00",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const connection = connections.find(item => item.id === spec.connectorId);
  const watching = spec.frequency === "change";
  return <form className="cortex-panel grid gap-4 p-5 text-sm @lg:grid-cols-2" onSubmit={async e => {
    e.preventDefault();
    setSaving(true);
    try {
      await request(plan ? "/" + plan.id : "", plan ? "PUT" : "POST", {
        ...spec, budget: budgetFrom(new FormData(e.currentTarget)),
        watchPath: watching && !spec.connectorId ? spec.watchPath?.trim() : null,
        watchEvent: watching && !spec.connectorId ? spec.watchEvent : "change",
        date: spec.frequency === "once" ? spec.date : null,
      });
      close(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
      setSaving(false);
    }
  }}>
    <h2 className="col-span-full text-base font-medium">{plan ? "编辑定时任务" : "新建定时任务"}</h2>
    <label>任务名称<input required maxLength={80} className={field} value={spec.name}
      placeholder="例如，每周项目进展" onChange={e => set({...spec, name: e.target.value})} /></label>
    <label>工作空间<select className={field} value={spec.projectId ?? ""}
      onChange={e => set({...spec, projectId: e.target.value || null, connectorId: null})}>
      <option value="">个人工作区</option>
      {spec.projectId && !projects.some(p => p.id === spec.projectId) && <option value={spec.projectId}>原项目</option>}
      {projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.archived && "（已归档）"}</option>)}
    </select></label>
    <label className="col-span-full">数据源（可选）
      <select className={field} value={spec.connectorId ?? ""} onChange={e => set({...spec, connectorId: e.target.value || null})}>
        <option value="">不连接外部数据</option>
        {spec.connectorId && !connections.some(item => item.id === spec.connectorId) &&
          <option value={spec.connectorId} disabled>原连接不可用，请重新选择</option>}
        {connections.filter(item => item.projectId === spec.projectId).map(item =>
          <option key={item.id} value={item.id}>{sourceLabels[item.kind]} · {item.name}</option>)}
      </select>
    </label>
    {spec.connectorId && <p className="text-muted col-span-full">{connection?.kind === "github" ? "每次运行会将最近 7 天的议题统计和最多 50 条明细发送给模型。" :
        "每次运行重新读取数据，将来源、全表统计和最多 20 行样本发送给模型。"}仅允许计算、日期和新建文件工具，受项目权限限制。</p>}
    <label className="col-span-full">提示词模板（可选）
      <select className={field} value="" onChange={e => {
        const template = LIBRARY_ITEMS.find(item => item.id === e.target.value);
        if (template && (!spec.prompt.trim() || confirm("用模板替换当前执行指令？"))) {
          set({...spec, name: spec.name || template.title, prompt: template.prompt});
        }
      }}>
        <option value="">选择模板填入执行指令</option>
        {LIBRARY_ITEMS.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </label>
    <label className="col-span-full">执行指令<textarea required maxLength={16000} rows={4} className={field}
      placeholder="描述要执行的任务，或以 /技能名 开头调用技能" value={spec.prompt}
      onChange={e => set({...spec, prompt: e.target.value})} /></label>
    <label>执行频率<select className={field} value={spec.frequency}
      onChange={e => set({...spec, frequency: e.target.value as Spec["frequency"]})}>
      {Object.entries(frequencies).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {spec.frequency === "once" && <label>执行日期<input className={field} required type="date" value={spec.date ?? ""}
      onChange={e => set({...spec, date: e.target.value})} /></label>}
    {spec.frequency === "weekly" && <label>星期<select className={field} value={spec.dayOfWeek}
      onChange={e => set({...spec, dayOfWeek: Number(e.target.value)})}>
      {days.map((day, i) => <option key={day} value={i}>{day}</option>)}
    </select></label>}
    {watching && <>
      <label>检查间隔（分钟）<input className={field} type="number" required min={1} max={1440}
        value={spec.intervalMinutes ?? 15} onChange={e => set({...spec, intervalMinutes: Number(e.target.value)})} /></label>
      {!spec.connectorId && <>
        <label>监控文件<input className={field} placeholder="例如，data/orders.csv" maxLength={500} required
          value={spec.watchPath ?? ""} onChange={e => set({...spec, watchPath: e.target.value})} /></label>
        <label>触发条件<select className={field} value={spec.watchEvent ?? "change"}
          onChange={e => set({...spec, watchEvent: e.target.value as Spec["watchEvent"]})}>
          {Object.entries(events).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select></label>
      </>}
      <p className="text-muted col-span-full">保存后重新建立基准。{spec.connectorId ? "首次成功读取数据源时仅记录基准。" :
        "填写工作区相对路径，支持尚未创建的文件，最大 16 MiB。"}检测到变化才会执行指令，结束后发送站内通知。</p>
    </>}
    {!watching && <><label>执行时间<input required className={field} type="time" value={spec.at}
      onChange={e => set({...spec, at: e.target.value})} /></label>
    <label>时区<input required list="schedule-zones" className={field} value={spec.timezone}
      onChange={e => set({...spec, timezone: e.target.value})} /></label>
    <datalist id="schedule-zones">{zones.map(zone => <option key={zone} value={zone} />)}</datalist>
    </>}
    <details className="col-span-full" open={!!spec.budget}>
      <summary className="cursor-pointer">单次执行预算（可选）</summary>
      <div className="mt-3"><BudgetFields value={spec.budget} /></div>
    </details>
    <p className="text-muted col-span-full">每次执行会新建对话。请为成果指定新文件名，避免覆盖。需要授权时，点击「查看记录」后选择「去确认」。{plan && !plan.enabled && "保存后仍保持暂停。"}</p>
    {error && <p role="alert" className="text-danger col-span-full">{error}</p>}
    <div className="col-span-full flex justify-end gap-2">
      <button type="button" className="cortex-secondary" disabled={saving} onClick={() => close(false)}>取消</button>
      <button className="cortex-primary" disabled={saving || !spec.name.trim() || !spec.prompt.trim()}>保存任务</button>
    </div>
  </form>;
}

function format(at: number, timeZone: string) {
  try {
    return new Date(at).toLocaleString("zh-CN", {timeZone, dateStyle: "short", timeStyle: "short"});
  } catch {
    return new Date(at).toISOString();
  }
}

export function Schedules({weekly, openSources}: {weekly?: Connector; openSources: () => void}) {
  const [expandedId, setExpandedId] = useState<string>();
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [preset, setPreset] = useState(weekly);
  const [connections, setConnections] = useState<Connector[] | null>(null);
  const [editing, edit] = useState<Plan | null | undefined>(weekly ? null : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, refresh] = useState(0);
  const [loadError, setLoadError] = useState("");
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await request();
        if (!disposed) { setPlans(result); setLoadError(""); }
      } catch {
        if (!disposed) setLoadError("定时任务加载失败，正在重试…");
      } finally {
        if (!disposed) timer = setTimeout(poll, 3000);
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [reload]);
  useEffect(() => {
    connectorsApi.list().then(setConnections).catch(() => setError("数据源列表加载失败，请刷新页面"));
    projectsApi.list().then(setProjects).catch(() => setError("项目列表加载失败，请刷新页面"));
  }, []);
  async function act(plan: Plan, action: "pause" | "resume" | "run" | "delete") {
    const deleting = action === "delete";
    if (deleting && !confirm("删除「" + plan.spec.name + "」？已入队的任务会继续执行，历史记录会保留。")) return;
    setError("");
    setBusy(true);
    try {
      const result = await request("/" + plan.id + (deleting ? "" : "/" + action), deleting ? "DELETE" : "POST");
      setPlans(rows => rows?.flatMap(row => row.id !== plan.id ? [row] : deleting ? [] : [result]) ?? null);
      refresh(n => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-4" ref={top}>
    {(error || loadError) && <p role="alert" className="text-danger text-sm">{error || loadError}</p>}
    {editing !== undefined ? <Editor plan={editing} projects={projects} connections={connections ?? (weekly ? [weekly] : [])} weekly={preset} close={saved => {
      setPreset(undefined);
      edit(undefined);
      if (saved) refresh(n => n + 1);
    }} /> : <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted text-sm">按时间或数据变化执行，结果将发送到站内通知。</p>
        <div className="flex flex-wrap gap-2">
          <button className="cortex-secondary" onClick={openSources}>数据源</button>
          <button className="cortex-primary" onClick={() => edit(null)}><Plus />新建定时任务</button>
        </div>
      </div>
      {!plans && !loadError && <p className="text-muted">正在加载…</p>}
      {plans?.length === 0 && <div className="cortex-panel flex flex-col items-center gap-3 px-4 py-16 text-center">
        <Clock className="size-9 text-[var(--cortex-ink)]" /><h2>暂无定时任务</h2>
        <p className="text-muted text-sm">安排每日资料整理或每周项目总结。</p>
      </div>}
      <ul className="cortex-panel divide-separator divide-y empty:hidden">
        {plans?.map(plan => {
          const s = plan.spec;
          const watching = s.frequency === "change";
          const revoked = !!s.connectorId && !plan.connectorName;
          const project = projects.find(p => p.id === s.projectId);
          return <li key={plan.id} className="space-y-2 p-5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-medium wrap-anywhere">{s.name}</h2>
              <span className="bg-default rounded-full px-2 py-1 text-xs">{plan.pending ? "提交中" : !plan.enabled ? "已暂停" : plan.nextAt ? "已启用" : "已触发"}</span>
              <span className="text-muted">{s.projectId ? project?.name ?? "项目空间" : "个人工作区"}</span>
              <button className="text-muted hover:text-danger ml-auto px-2 py-1.5" disabled={busy}
                onClick={() => act(plan, "delete")}>删除</button>
            </div>
            {plan.connectorName && <p className="text-muted wrap-anywhere">{sourceLabels[plan.connectorKind]} · {plan.connectorName}</p>}
            {revoked && <p className="text-danger">数据源已撤销，请编辑计划重新绑定。</p>}
            <p className="line-clamp-2 wrap-anywhere">{s.prompt}</p>
            {watching ? <>
              <p className="wrap-anywhere">{s.watchPath || plan.connectorName} · {events[s.watchEvent ?? "change"]} · 每 {s.intervalMinutes} 分钟检查</p>
              {plan.watchError ? <p className="text-danger">{plan.watchError}</p> :
                <p className="text-muted text-xs">{plan.baseline ? "已建立基准" : "等待首次检查"}{plan.checkedAt && " · 上次检查 " + format(plan.checkedAt, s.timezone)}</p>}
            </> : <p>{frequencies[s.frequency]} {s.frequency === "weekly" ? days[s.dayOfWeek] : s.frequency === "once" ? s.date : ""} {s.at} · {s.timezone}</p>}
            <div className="text-muted flex flex-wrap gap-x-5 gap-y-1 text-xs">
              {plan.nextAt && <span>{watching ? "下次检查" : "下次执行"} {format(plan.nextAt, s.timezone)}</span>}
              {plan.lastAt && plan.lastStatus && <span>最近执行 {format(plan.lastAt, s.timezone)} · {taskLabels[plan.lastStatus]}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-2 @max-lg:[&>button]:px-2">
              <button className="cortex-secondary" disabled={busy || plan.pending || plan.busy || revoked || (watching && !plan.enabled)} onClick={() => act(plan, "run")}>{watching ? "立即检查" : "立即运行"}</button>
              {(plan.nextAt || !plan.enabled) && <button className="cortex-secondary" disabled={busy || revoked}
                onClick={() => act(plan, plan.enabled ? "pause" : "resume")}>{plan.enabled ? "暂停计划" : "恢复计划"}</button>}
              <button className="cortex-secondary" disabled={busy || plan.pending} onClick={() => {
                edit(plan); top.current?.scrollIntoView({block: "start"});
              }}>编辑</button>
              <button className="cortex-secondary" aria-expanded={expandedId === plan.id}
                onClick={() => setExpandedId(expandedId === plan.id ? undefined : plan.id)}>
                {expandedId === plan.id ? "收起记录" : "查看记录"}
              </button>
            </div>
            {expandedId === plan.id && <ScheduleRuns scheduleId={plan.id} />}
          </li>;
        })}
      </ul>
    </>}
  </div>;
}
