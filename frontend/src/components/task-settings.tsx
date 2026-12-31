"use client";

import {useEffect, useRef, useState} from "react";

import type {Budget, TaskOptions, Usage} from "../lib/tasks";

const fields = [
  ["maxTokens", "Token 总上限", 1, 100000000],
  ["timeoutSeconds", "最长执行秒数", 1, 86400],
  ["maxCost", "费用上限（元）", 0.000001, 1000000],
  ["inputPerMillion", "输入单价（元 / 百万 Token）", 0, 1000000],
  ["outputPerMillion", "输出单价（元 / 百万 Token）", 0, 1000000],
] as const;

export function budgetFrom(data: FormData): Budget | undefined {
  const result: Budget = {};
  for (const [key] of fields) {
    const value = data.get(key);
    if (value) result[key] = Number(value);
  }
  if (result.maxCost != null || result.inputPerMillion != null || result.outputPerMillion != null) {
    if (result.inputPerMillion == null || result.outputPerMillion == null ||
      !(result.inputPerMillion || result.outputPerMillion)) {
      throw new Error("请填写输入和输出两项单价，至少一项大于零。");
    }
  }
  return Object.keys(result).length ? result : undefined;
}

export function BudgetFields({value}: {value?: Budget | null}) {
  return <fieldset className="grid min-w-0 grid-cols-2 gap-3">
    {fields.map(([key, label, min, max]) => <label key={key} className={key === "maxCost" ? "col-span-full" : "min-w-0"}>
      {label}
      <input name={key} type="number" min={min} max={max} step={min === 1 ? 1 : "any"} defaultValue={value?.[key] ?? ""}
        placeholder={min === 0 ? "按所选模型填写" : "不限"}
        className="border-border bg-background mt-1.5 block w-full min-w-0 rounded-xl border px-3 py-2 text-sm" />
    </label>)}
    <p className="text-muted col-span-full text-xs leading-5">输入、输出、子任务和复核共用额度。费用按所填单价估算。调用前保守预留，额度不足可能提前停止。执行时长包括暂停和等待确认。设置预算后，本轮不自动提取个人长期记忆。</p>
  </fieldset>;
}

export function UsageLine({usage}: {usage?: Usage}) {
  if (!usage) return null;
  return <p className="text-muted text-xs leading-5 tabular-nums" role="status">
    {usage.estimated ? "预留及用量" : "本次用量"} · {usage.calls} 次调用 · {usage.totalTokens.toLocaleString()} Token
    {usage.cost != null && " · 约 ¥" + Number(usage.cost.toFixed(6))}
    {" · " + (usage.elapsedMs / 1000).toFixed(1)} 秒
    {usage.stoppedBy && " · " + usage.stoppedBy + "预算不足"}
  </p>;
}

type Lesson = {topic: string; hint: string; kind: "method" | "correction"; hits: number};

export function TaskSettings({value, save, close, thread}: {
  value: TaskOptions; save: (next: TaskOptions) => void; close: () => void; thread: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<Lesson[]>();
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const url = "/agent/experience?threadId=" + encodeURIComponent(thread);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const controller = new AbortController();
    fetch(url, {signal: controller.signal, cache: "no-store"}).then(async r => {
      if (!r.ok) throw new Error();
      setItems((await r.json()).items);
    }).catch(() => {if (!controller.signal.aborted) setLoadError("无法读取任务经验");});
    return () => {controller.abort();};
  }, [url]);
  return <dialog ref={dialog} aria-labelledby="task-settings-title" onCancel={close}
    className="cortex-panel text-foreground m-auto max-h-[85dvh] w-[min(94vw,480px)] overflow-y-auto rounded-2xl p-0 text-sm shadow-xl backdrop:bg-black/30">
    <form onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      try {
        save({budget: budgetFrom(data), learning: data.has("learning")});
      } catch (err) {
        setError(err instanceof Error ? err.message : "请检查输入");
      }
    }}>
      <div className="space-y-4 p-5">
        <header>
          <h2 className="text-base font-medium" id="task-settings-title">任务设置</h2>
          <p className="text-muted mt-1 text-xs">仅应用于下一次发送，留空沿用默认设置。</p>
        </header>
        <BudgetFields value={value.budget} />
        <label className="border-border flex items-center gap-2 border-t pt-4">
          <input name="learning" type="checkbox" defaultChecked={value.learning !== false} />
          使用并积累同类任务经验
        </label>
        <details>
          <summary className="cursor-pointer">当前工作区的任务经验{items ? " · " + items.length : ""}</summary>
          <p className="text-muted mt-2 text-xs leading-5">只记录工具顺序和纠错规则，不保存原文。30 天未更新的经验不再使用。</p>
          {loadError && <p role="alert" className="text-danger mt-2">{loadError}</p>}
          {items?.map(item => <div className="border-border mt-3 border-t pt-3" key={item.topic + item.hint}>
            <p className="text-muted mb-1 text-xs">{item.topic} · {item.kind === "method" ? "已验收" : "纠错"} · {item.hits} 次</p>
            <p className="wrap-anywhere">{item.hint}</p>
          </div>)}
          {items?.length === 0 && <p className="text-muted mt-2">还没有可用经验。</p>}
          {!!items?.length && <button type="button" className="text-danger mt-4" onClick={async () => {
            if (!confirm("清空当前工作区的任务经验？此操作无法撤销。")) return;
            try {
              if (!(await fetch(url, {method: "DELETE"})).ok) throw new Error();
              setItems([]); setLoadError("");
            } catch {setLoadError("清空失败，请重试");}
          }}>清空当前工作区经验</button>}
        </details>
        {error && <p className="text-danger" role="alert">{error}</p>}
      </div>
      <div className="border-border flex justify-end gap-2 border-t px-5 py-3">
        <button type="button" className="cortex-secondary" onClick={close}>取消</button>
        <button type="submit" className="cortex-primary">应用到下次发送</button>
      </div>
    </form>
  </dialog>;
}
