"use client";

import {ArrowLeft, Check, CircleCheckFill, Cloud, Copy, Cube, Eye, EyeSlash, Key, Layers, Magnifier, Pencil, Plus, Pulse, Server, ShieldCheck, TrashBin, Xmark} from "@gravity-ui/icons";
import {useEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {allowedEfforts, defaults, efforts, type Effort, type ModelOptions, loadModels, modelName, profileFor, type ModelProfile} from "../lib/model-choice";

const field = "mt-2 w-full rounded-xl border border-border bg-surface px-3 py-2.5 font-normal outline-none focus:border-foreground focus:ring-2 focus:ring-default";
const action = "inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 font-medium hover:bg-default transition-colors disabled:opacity-50";
const secondary = action + " border border-border";
const primary = "inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 font-medium text-accent-foreground hover:opacity-85 disabled:opacity-50";
const empty = {id: "", name: "", model: "", endpoint: "", hasKey: false};
type Result = {details: Record<string, Partial<ModelOptions>>; models: string[]; ms: number};

function Mark({id}: {id: string}) {
  const item = profileFor(id);
  const Icon = !item ? Layers : item.endpoint ? Cloud : Cube;
  return <span className={"grid size-9 shrink-0 place-items-center rounded-xl " + (!item ?
    "bg-accent text-accent-foreground" : item.endpoint ? "bg-indigo-100 text-indigo-700" : "bg-teal-100 text-teal-800")}>
    <Icon className="size-[18px]" />
  </span>;
}

// Stagger the control points so a crest travels across the dotted surface.
const wavePaths = Array.from({length: 34}, (_, i) => {
  const frames = Array.from({length: 16}, (_, frame) => {
    const phase = frame * Math.PI / 8 - i * 0.055;
    const shift = (delay: number, amplitude: number) => Math.round(amplitude * Math.sin(phase - delay));
    return `M0 ${98+i+shift(0, 9)} C90 ${96-i*3.7+shift(1, 22)} 110 ${-74+i*7+shift(2, 26)} 175 ${41+i*1.6+shift(3, 15)} S245 ${65-i*3+shift(4, 23)} 274 ${16-i+shift(5, 12)}`;
  });
  return <path key={i} d={frames[0]} stroke={`hsl(${245-i*1.5} 76% 60%)`} strokeWidth="1.55"
    strokeLinecap="round" strokeDasharray="0.1 4" opacity={0.28+i*0.014} fill="none">
    <animate attributeName="d" values={[...frames, frames[0]].join(";")} dur="6s" repeatCount="indefinite" />
    <animate attributeName="stroke-dashoffset" from="0" to="-41" dur="4s" repeatCount="indefinite" />
  </path>;
});

function Wave() {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = ref.current!;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => motion.matches ? svg.pauseAnimations() : svg.unpauseAnimations();
    sync();
    motion.addEventListener("change", sync);
    return () => motion.removeEventListener("change", sync);
  }, []);
  return <svg ref={ref} className="pointer-events-none absolute right-0 top-0 h-full w-1/2"
    viewBox="0 0 240 120" preserveAspectRatio="none" aria-hidden>{wavePaths}</svg>;
}

async function request(path: string, method: string, body?: object) {
  const response = await fetch("/agent/models" + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(typeof data?.detail === "string" ? data.detail :
    response.status === 422 ? "请检查名称和模型 ID，模型 ID 不能包含空格" : "请求失败，请稍后重试");
  return data;
}

export function ModelManager({models, current, close, refresh}: {
  models: readonly string[];
  current: string | null;
  close: () => void;
  refresh: (models: readonly string[], selected: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState(current || models[0]);
  const [draft, setDraft] = useState<ModelProfile | null>(null);
  const [query, search] = useState("");
  const [reveal, show] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [result, setResult] = useState<Result>();
  const [copied, copy] = useState(false);
  const [deleting, confirmDelete] = useState(false);
  const [details, showDetails] = useState(false);
  const item = profileFor(selected);
  const detected = draft ? result?.details?.[draft.model] : undefined;
  const options = {...defaults, ...detected, ...draft?.options};
  const enabled = allowedEfforts(options);
  function toggleEffort(id: Effort) {
    if (!draft) return;
    const picked = new Set(enabled);
    if (picked.has(id)) picked.delete(id);
    else picked.add(id);
    if (!picked.size) return;
    const thinkingModes = (Object.keys(efforts) as Effort[]).filter(mode => picked.has(mode));
    const thinking = picked.has(options.thinking) ? options.thinking : thinkingModes[0];
    setDraft({...draft, options: {...draft.options, thinkingModes, thinking}});
  }
  const saved = {...defaults, ...item?.options};
  const name = modelName(selected);
  const model = item?.model || selected;
  const matches = models.filter(id => [modelName(id), profileFor(id)?.model, profileFor(id)?.endpoint]
    .join(" ").toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => { dialog.current?.showModal(); }, []);

  function edit(value: ModelProfile | null) {
    setError("");
    setResult(undefined);
    if (value?.options?.contextWindow === null) {
      const options = {...value.options};
      delete options.contextWindow;
      value = {...value, options};
    }
    setDraft(value);
    if (value?.id && !value.options?.contextWindow) {
      void run("probe", {id: value.id, endpoint: value.endpoint});
    }
    show(false);
    confirmDelete(false);
    showDetails(true);
    copy(false);
  }

  async function run(kind: "save" | "delete" | "probe", body?: object) {
    setBusy(kind);
    setError("");
    setResult(undefined);
    try {
      if (kind === "probe") {
        setResult(await request("/probe", "POST", body));
        return;
      }
      const id = kind === "delete" ? selected : draft?.id;
      const data = await request(id ? "/" + encodeURIComponent(id) : "", kind === "delete" ? "DELETE" : id ? "PUT" : "POST", body);
      const list = await loadModels(new AbortController().signal);
      if (!list.length) throw new Error("修改已完成，请刷新页面重新加载模型");
      const next = !id ? data.id : current && list.includes(current) ? current : list[0];
      refresh(list, next);
      select(kind === "delete" ? next : data.id);
      search("");
      edit(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请稍后重试");
    } finally {
      setBusy("");
    }
  }

  function choose(id: string) {
    select(id);
    edit(null);
  }

  return createPortal(
    <dialog ref={dialog} aria-label="管理模型" onCancel={e => {e.preventDefault(); if (!busy) close();}}
      className="bg-surface text-foreground fixed inset-0 m-auto h-[min(752px,92dvh)] max-h-[94dvh] w-[min(880px,95vw)] max-w-none overflow-hidden rounded-3xl text-sm shadow-2xl backdrop:bg-black/30 backdrop:backdrop-blur-sm">
      <div className="flex h-full flex-col">
        <header className="border-border flex h-16 shrink-0 items-center gap-3 border-b px-4 sm:px-6">
          {details && <button className="md:hidden" aria-label="返回模型列表" disabled={!!busy} onClick={() => {edit(null); showDetails(false);}}><ArrowLeft /></button>}
          <h2 className="text-lg font-semibold">模型管理</h2>
          <span className="text-muted mr-auto text-xs">{models.length} 个模型</span>
          {!draft && <button className={primary} disabled={!!busy} onClick={() => edit(empty)}><Plus />添加模型</button>}
          <button className="hover:bg-default grid size-8 place-items-center rounded-full" aria-label="关闭" disabled={!!busy} onClick={close}><Xmark /></button>
        </header>
        <div className="flex min-h-0 flex-1">
          <aside className={`bg-surface-secondary border-border w-full shrink-0 overflow-y-auto p-4 md:block md:w-[280px] md:border-r ${details ? "hidden" : ""}`}>
            <label className="bg-surface border-border text-muted focus-within:border-foreground flex items-center gap-2 rounded-xl border px-3 py-2">
              <Magnifier /><input className="text-foreground min-w-0 flex-1 outline-none" placeholder="搜索名称、ID 或地址" value={query} onChange={e => search(e.target.value)} />
            </label>
            {["系统内置", "我的模型"].map((title, index) => {
              const ids = matches.filter(id => !!profileFor(id) === !!index);
              if (!ids.length && query) return null;
              return <section key={title}>
                <h3 className="text-muted mb-2 mt-6 px-2 text-xs font-medium">{title}</h3>
                {ids.map(id => <button key={id} disabled={!!busy} onClick={() => choose(id)}
                  className={`mb-1 flex w-full items-center gap-3 rounded-2xl border p-3 text-left ${selected === id && !draft ? "border-border bg-surface shadow-sm" : "hover:bg-default border-transparent"}`}>
                  <Mark id={id} />
                  <span className="min-w-0 flex-1"><span className="block truncate font-medium">{modelName(id)}</span>
                    <span className="text-muted mt-1 block truncate text-xs">{profileFor(id)?.model || "系统默认"}</span></span>
                  {current === id && <CircleCheckFill aria-label="使用中" className="shrink-0 text-[var(--cortex-success)]" />}
                </button>)}
                {!ids.length && <button className="border-border text-muted hover:bg-default flex w-full items-center justify-center gap-2 rounded-xl border border-dashed py-4" disabled={!!busy} onClick={() => edit(empty)}><Plus />接入第一个模型</button>}
              </section>;
            })}
            {!matches.length && <p className="text-muted mt-6 text-center">没有匹配的模型</p>}
          </aside>
          <main key={draft ? "form" : selected} className={`min-w-0 flex-1 overflow-y-auto p-5 md:block md:p-8 ${!details ? "hidden" : ""}`}>
            {draft ? <form className="grid gap-3" onSubmit={e => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              void run("save", {...Object.fromEntries(form), options: {...options, thinkingModes: enabled}, model: draft.model, name: draft.name.trim() || draft.model.slice(0,80)});
            }}>
              <h3 className="text-xl font-semibold">{draft.id ? "编辑模型" : "添加模型"}</h3>
              <fieldset disabled={!!busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
                <label className="min-w-0">基础地址<input className={field} type="url" required name="endpoint" maxLength={512} defaultValue={draft.endpoint} placeholder="例如 http://192.168.1.10:8000/v1" onChange={() => setResult(undefined)} /></label>
                <label className="min-w-0">API Key<span className="relative block"><input className={field + " pr-12"} type={reveal ? "text" : "password"} autoComplete="new-password" name="apiKey" maxLength={4096} placeholder={draft.hasKey ? "留空保留原密钥，换地址需重新填写" : "按需填写，加密保存"} onChange={() => setResult(undefined)} />
                    <button type="button" className="absolute inset-y-0 right-3" aria-label={reveal ? "隐藏密钥" : "显示密钥"} onClick={() => show(!reveal)}>{reveal ? <EyeSlash /> : <Eye />}</button></span></label>
                <div className="min-w-0 sm:col-span-2">
                  <div className="flex items-center justify-between"><label htmlFor="model-id">模型 ID</label>
                    <button type="button" className="flex items-center gap-1 text-xs font-medium hover:underline" onClick={e => {
                      const form = e.currentTarget.form!;
                      if (!(form.elements.namedItem("endpoint") as HTMLInputElement).reportValidity()) return;
                      void run("probe", {...Object.fromEntries(new FormData(form)), id: draft.id});
                    }}><Pulse />{busy === "probe" ? "正在获取…" : "获取模型列表"}</button></div>
                  <div className={result ? "grid gap-x-3 sm:grid-cols-2" : ""}>
                  <input id="model-id" className={field} required maxLength={160} pattern="\S+" value={draft.model} onChange={e => setDraft({...draft, model: e.target.value, options: e.target.value === draft.model ? draft.options : {}})} placeholder="手动输入或从接口列表选择" />
                  {result && <select aria-label="可用模型" className={field} value={result.models.includes(draft.model) ? draft.model : ""} onChange={e => setDraft({...draft, model: e.target.value, options: e.target.value === draft.model ? draft.options : {}})}>
                    <option disabled value="">选择模型（共 {result.models.length} 个）</option>
                    {result.models.map(id => <option key={id}>{id}</option>)}
                  </select>}
                  </div>
                </div>
                <label className="sm:col-span-2">显示名称<input className={field} maxLength={80} value={draft.name} onChange={e => setDraft({...draft, name: e.target.value})} placeholder="选填，默认使用模型 ID" /></label>
                <div className="border-border grid grid-cols-2 gap-3 border-t pt-3 sm:col-span-2">
                  <label>上下文长度 <span className="text-muted text-xs">tokens</span>
                    <input className={field} type="number" min={1} max={2147483647} step={1} placeholder="未指定" value={options.contextWindow ?? ""}
                      onChange={e => setDraft({...draft, options: {...draft.options, contextWindow: e.target.value ? Number(e.target.value) : null}})} />
                  </label>
                  <label>默认思考力度
                    <select className={field} value={options.thinking} onChange={e => setDraft({...draft, options: {...draft.options, thinking: e.target.value as Effort}})}>
                      {enabled.map(id => <option key={id} value={id}>{efforts[id]}</option>)}
                    </select>
                  </label>
                  <fieldset className="col-span-2 min-w-0">
                    <legend className="mb-2">聊天框可选力度 <span className="text-muted text-xs">至少选择一项</span></legend>
                    <div className="flex flex-wrap gap-1.5">
                      {(Object.keys(efforts) as Effort[]).map(id => {
                        const checked = enabled.includes(id);
                        return <button type="button" key={id} aria-pressed={checked} disabled={checked && enabled.length === 1}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium ${checked ? "bg-accent text-accent-foreground border-accent" : "border-border hover:bg-default"}`}
                          onClick={() => toggleEffort(id)}>{efforts[id]}</button>;
                      })}
                    </div>
                  </fieldset>
                  {(["images", "tools"] as const).map(key => <label key={key} className="bg-surface-secondary flex cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-3">
                    {key === "images" ? "图片输入" : "工具调用"}
                    <input type="checkbox" role="switch" className="bg-[var(--muted)] checked:bg-[var(--cortex-success)] relative h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full before:absolute before:top-0.5 before:left-0.5 before:size-4 before:rounded-full before:bg-white before:shadow-sm before:transition-transform checked:before:translate-x-4 "
                      checked={options[key]} onChange={e => setDraft({...draft, options: {...draft.options, [key]: e.target.checked}})} />
                  </label>)}
                </div>
                <p className="text-muted text-xs leading-5 sm:col-span-2">
                  {detected && Object.keys(detected).length ? "接口声明：" + [
                    detected.contextWindow && detected.contextWindow.toLocaleString() + " tokens",
                    detected.thinking && "思考 " + efforts[detected.thinking],
                    detected.images != null && (detected.images ? "支持图片" : "不支持图片"),
                    detected.tools != null && (detected.tools ? "支持工具" : "不支持工具"),
                  ].filter(Boolean).join("，") + "。" : "获取列表后可自动填入接口声明的参数。"}
                  未声明的能力请按模型实际支持情况设置。
                </p>
              </fieldset>
              <p className="text-muted text-xs leading-5">支持内网和公网地址。HTTP 会明文传输密钥和对话，请仅在可信网络中使用。</p>
              <div className="bg-surface sticky -bottom-5 flex justify-end gap-2 py-2 md:-bottom-8">
                <button type="button" className={action} disabled={!!busy} onClick={() => edit(null)}>取消</button>
                <button className={primary} disabled={!!busy}>{draft.id ? "保存修改" : "保存并切换"}</button>
              </div>
            </form> : <>
              <section className="relative overflow-hidden rounded-2xl bg-linear-to-br from-[#eff3fc] via-[#edf1fc] to-[#e1e6fb] p-6 text-[#1e253b]">
                <Wave />
                <div className="relative w-fit max-w-[78%]">
                  <div className="flex items-center gap-2 text-xs font-medium">
                    {selected === current ? <><CircleCheckFill className="text-emerald-700" />正在使用</> : <><Cube />{item ? "自定义模型" : "系统内置"}</>}
                  </div>
                  <h3 className="mt-3 break-all text-2xl font-semibold tracking-tight">{name}</h3>
                  <p className="mt-1 text-xs text-slate-600">{item?.endpoint ? "独立接口" : "系统接口"} · OpenAI 兼容</p>
                </div>
              </section>
              <div className="mb-2 mt-6 flex flex-wrap items-center gap-2">
                <h4 className="mr-auto text-base font-semibold">连接信息</h4>
                <button className={secondary} disabled={!!busy} onClick={() => void run("probe", {id: item?.id, endpoint: item?.endpoint})}>
                  <Pulse />{busy ? "检测中…" : "测试连接"}
                </button>
                {item && <button className={secondary} disabled={!!busy} onClick={() => edit(item)}><Pencil />编辑</button>}
              </div>
              <dl className="divide-border divide-y">
                {[
                  [<Cube key="model" />, "模型 ID", model],
                  [<Server key="endpoint" />, "基础地址", item?.endpoint || "由系统统一管理"],
                  [<Key key="key" />, "API Key", !item?.endpoint ? "使用系统密钥" : item.hasKey ? "已加密保存" : "未配置"],
                  [<Layers key="api" />, "调用方式", "Chat Completions"],
                ].map(([icon, label, value], i) => <div key={i} className="flex items-center gap-3 py-3">
                  <dt className="text-muted flex w-24 shrink-0 items-center gap-2">{icon}{label}</dt>
                  <dd className="flex min-w-0 flex-1 items-center justify-end gap-2 break-all text-right">{value}
                    {!i && <button className="text-muted hover:text-foreground" aria-label="复制模型 ID" onClick={async () => {
                      try { await navigator.clipboard.writeText(model); copy(true); } catch { setError("浏览器不支持复制，请手动选择模型 ID"); }
                    }}>{copied ? <Check /> : <Copy />}</button>}
                  </dd>
                </div>)}
                {item && <>
                  <div className="flex justify-between gap-3 py-3"><dt className="text-muted">上下文长度</dt><dd>{saved.contextWindow ? saved.contextWindow.toLocaleString() + " tokens" : "未指定"}</dd></div>
                  <div className="flex justify-between gap-3 py-3"><dt className="text-muted">思考力度</dt><dd>{efforts[saved.thinking]}</dd></div>
                  <div className="flex flex-wrap justify-between gap-3 py-3"><dt className="text-muted">模型能力</dt><dd>图片输入{saved.images ? "已开" : "已关"} · 工具调用{saved.tools ? "已开" : "已关"}</dd></div>
                </>}
              </dl>
              {result ? <p role="status" className="bg-surface-secondary mt-3 rounded-xl p-3 text-sm">
                列表接口已连接 · {result.ms} ms · {result.models.includes(model) ? "已找到该模型" : "列表中未找到该模型"}
              </p> : <div className="text-muted mt-3 flex gap-2 text-xs leading-5"><ShieldCheck className="mt-0.5 shrink-0" />
                <span>测试仅获取模型列表，不发送对话。{item && allowedEfforts(saved).length === 1 ? "可在编辑中添加思考档位。" : "可在聊天框调整思考力度。"}</span></div>}
              <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                {deleting ? <>
                  <span className="mr-auto">确认删除此模型？{selected === current && "将切回系统默认。"}</span>
                  <button className={action} disabled={!!busy} onClick={() => confirmDelete(false)}>取消</button>
                  <button className={action + " text-danger"} disabled={!!busy} onClick={() => void run("delete")}>确认删除</button>
                </> : <>
                  {item && <button className={action + " text-muted hover:text-danger mr-auto"} disabled={!!busy} onClick={() => confirmDelete(true)}><TrashBin />删除</button>}
                  <button className={primary} disabled={!!busy} onClick={() => {refresh(models, selected); close();}}>
                    {selected === current ? "返回对话" : "切换到此模型"}
                  </button>
                </>}
              </div>
            </>}
            {error && <p role="alert" className="text-danger mt-3">{error}</p>}
          </main>
        </div>
      </div>
    </dialog>, document.body);
}
