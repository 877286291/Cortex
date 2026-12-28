"use client";

import {Archive, ArrowDownToLine, ArrowRotateRight, ChevronDown, Magnifier, TrashBin} from "@gravity-ui/icons";
import {useAppLayout} from "@heroui-pro/react";
import Link from "next/link";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";

import {Snapshot, textFile} from "../components/artifact-snapshot";
import {FileIcon} from "../components/workspace-tree/file-icon";
import {formatBytes, isImageFile, isSheetFile} from "../components/workspace-tree/helpers";
import {
  ARCHIVE_CHANGED, FILE_RESTORED, compareVersion, groupVersions, listVersions, removeArtifact, restoreVersion,
  sources, versionUrl, type Version,
} from "../lib/artifacts";
import {useOpenWorkspacePreview} from "../lib/workspace-preview";

const filters = ["全部", "文档", "表格", "图片", "其他"];
const iconButton = "text-muted hover:bg-default hover:text-foreground rounded-lg p-2";
const date = (at: number) => new Date(at).toLocaleString("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
function category(path: string) {
  if (isSheetFile(path)) return "表格";
  if (isImageFile(path)) return "图片";
  return /\.(docx?|pdf|md|txt|pptx?|odt|odp)$/i.test(path) ? "文档" : "其他";
}

function Changes({row}: {row: Version}) {
  const [lines, setLines] = useState<string[]>([]);
  const [message, setMessage] = useState("正在比较…");
  useEffect(() => {
    let active = true;
    compareVersion(row.id).then(({lines}) => {
      if (active) {
        setLines(lines);
        setMessage(lines.length ? "" : "两个版本内容相同");
      }
    }).catch((err) => {
      if (active) setMessage(err instanceof Error ? err.message : "比较失败");
    });
    return () => {active = false;};
  }, [row.id]);

  return (
    <div className="bg-background mt-3 rounded-lg p-3 text-xs">
      <p className="text-muted mb-2">V{row.version - 1} → V{row.version}　{message}</p>
      <pre className="max-h-72 overflow-auto leading-5">{lines.map((line, index) => (
        <span key={index} className={line.startsWith("+") ? "bg-success/10 text-success" :
          line.startsWith("-") ? "bg-danger/10 text-danger" : "text-muted"}>{line.replace(/\r?\n$/, "") + "\n"}</span>
      ))}</pre>
    </div>
  );
}

function Versions({rows, reload}: {rows: Version[]; reload: (message: string) => void}) {
  const head = rows[0];
  const open = useOpenWorkspacePreview();
  const layout = useAppLayout();
  const [diff, setDiff] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(version?: Version) {
    const prompt = version
      ? "将「" + head.path + "」恢复到 V" + version.version + "？工作区现有内容如有变化会先保存为独立版本。"
      : "从成果库移除「" + head.path + "」的全部 " + rows.length + " 个版本？工作区文件会保留。此操作无法撤销。";
    if (!window.confirm(prompt)) return;
    setBusy(true);
    setError("");
    try {
      if (version) {
        const result = await restoreVersion(version.id, head.id);
        window.dispatchEvent(new Event(FILE_RESTORED));
        reload(result.version === head.version ? "工作区已是该版本" : "已恢复到工作区，当前为 V" + result.version);
      } else {
        await removeArtifact(head.id);
        reload("已移除归档，工作区文件已保留");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-default/35 rounded-xl px-4 py-3 sm:ml-12">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <h2 className="mr-auto font-semibold">版本历史</h2>
        <button className="hover:underline" onClick={() => {open?.(head.path); layout?.setAsideOpen(true);}}>查看工作区文件</button>
        <button className={iconButton + " hover:text-danger"} aria-label="移除归档" title="移除归档" disabled={busy} onClick={() => void change()}><TrashBin /></button>
      </div>
      {error && <p role="alert" className="text-danger text-sm">{error}</p>}
      <ol className="divide-border divide-y">
        {rows.map((row) => (
          <li key={row.id} className="py-3 text-sm">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="font-mono font-medium">V{row.version}</span>
              <div className="mr-auto">
                <p>{row.restoredFrom ? "从 V" + row.restoredFrom + " 恢复" : sources[row.source]}
                  {row.threadId && <Link className="text-accent ml-2 text-xs hover:underline" href={"/" + encodeURIComponent(row.threadId)}>来源会话 ↗</Link>}
                </p>
                <p className="text-muted text-xs">{date(row.createdAt)} · {formatBytes(row.size)}</p>
              </div>
              <div className="flex items-center gap-4 text-xs">
                {row.version > 1 && textFile(row.path) && (
                  <button className="hover:underline" aria-expanded={diff === row.id}
                    onClick={() => {setPreview(null); setDiff(diff === row.id ? null : row.id);}}>
                    {diff === row.id ? "收起差异" : "对比上版"}
                  </button>
                )}
                <button className="hover:underline" aria-expanded={preview === row.id}
                  onClick={() => {setDiff(null); setPreview(preview === row.id ? null : row.id);}}>{preview === row.id ? "收起" : "查看"}</button>
                <a className="hover:underline" href={versionUrl(row.id)} download>下载</a>
                <button className="text-accent hover:underline" disabled={busy} onClick={() => void change(row)}>恢复</button>
              </div>
            </div>
            {diff === row.id && <Changes row={row} />}
            {preview === row.id && <div className="mt-3"><Snapshot item={row} /></div>}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function ArtifactsPage() {
  const [rows, setRows] = useState<Version[] | null>(null);
  const [filter, setFilter] = useState("全部");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef(0);
  const reload = useCallback(async (message = "") => {
    const id = ++request.current;
    try {
      const result = await listVersions();
      if (id !== request.current) return;
      setRows(result.versions);
      setError("");
      if (message) setNotice(message);
    } catch (err) {
      if (id === request.current) setError(err instanceof Error ? err.message : "加载失败");
    }
  }, []);

  useEffect(() => {
    const refresh = () => void reload();
    refresh();
    window.addEventListener(ARCHIVE_CHANGED, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener(ARCHIVE_CHANGED, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [reload]);

  const groups = useMemo(() => groupVersions(rows ?? []), [rows]);
  const visible = groups.filter(([file]) => (filter === "全部" || category(file.path) === filter)
    && file.path.toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-5 py-9 sm:px-10">
        <header className="flex flex-wrap items-center gap-3">
          <h1 className="mr-auto text-2xl font-semibold">成果库 <span className="text-muted ml-1 text-base font-normal">{groups.length} 份文件</span></h1>
          <label className="bg-default/60 focus-within:ring-accent flex min-w-0 items-center gap-2 rounded-xl px-3 py-2 focus-within:ring-2">
            <Magnifier className="text-muted" />
            <input type="search" aria-label="搜索文件名或路径" placeholder="搜索文件名或路径" value={search}
              className="min-w-0 bg-transparent text-sm outline-none" onChange={(e) => setSearch(e.target.value)} />
          </label>
          <button className={iconButton} aria-label="刷新成果库" onClick={() => void reload("已刷新")}><ArrowRotateRight /></button>
        </header>
        <div className="border-border mt-6 flex gap-5 overflow-x-auto border-b text-sm">
          {filters.map((label) => (
            <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}
              className="text-muted aria-pressed:text-foreground aria-pressed:border-foreground shrink-0 border-b-2 border-transparent py-3 aria-pressed:font-semibold">
              {label}
            </button>
          ))}
        </div>
        {error && <p role="alert" className="text-danger mt-4 text-sm">{error}</p>}
        {notice && <button className="text-muted mt-4 text-sm" aria-live="polite" onClick={() => setNotice("")}>{notice} ×</button>}
        {!rows && !error && <p className="text-muted py-10">正在加载成果…</p>}
        {rows && !visible.length && (
          <div className="text-muted flex flex-col items-center gap-3 py-20 text-center text-sm">
            <Archive className="size-8" />
            <p className="text-foreground font-medium">{rows.length ? "没有匹配的文件" : "还没有归档文件"}</p>
            {rows.length ? <button className="underline" onClick={() => {setFilter("全部"); setSearch("");}}>清除筛选</button>
              : <p>Agent 写入和交付的文件会出现在这里。也可以在工作区预览中点击「保存到成果库」。</p>}
          </div>
        )}
        <ul className="divide-border divide-y">
          {visible.map((versions) => {
            const file = versions[0];
            const name = file.path.split("/").pop()!;
            const isOpen = expanded === file.path;
            return (
              <li key={file.path} className="py-2">
                <div className="hover:bg-default/40 flex items-center gap-2 rounded-xl px-2 py-2">
                  <button className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? "" : file.path)}>
                    <span className="bg-default/60 grid size-10 shrink-0 place-items-center rounded-xl [&>svg]:size-5"><FileIcon name={name} /></span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{name}</p>
                      <p className="text-muted truncate text-xs" title={file.path}>{file.path.slice(0, -name.length) || "工作区根目录"} · {formatBytes(file.size)}</p>
                    </div>
                    <span className="text-muted hidden text-xs tabular-nums sm:block">{date(file.createdAt)}</span>
                    <span className="text-muted flex items-center gap-1 text-xs">{versions.length} 版<ChevronDown className={isOpen ? "rotate-180" : ""} /></span>
                  </button>
                  <a className={iconButton} title="下载最新归档" aria-label={"下载 " + name} href={versionUrl(file.id)} download><ArrowDownToLine /></a>
                </div>
                {isOpen && <Versions rows={versions} reload={reload} />}
              </li>
            );
          })}
        </ul>
      </div>
    </main>
  );
}
