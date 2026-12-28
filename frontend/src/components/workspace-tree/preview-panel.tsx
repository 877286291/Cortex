"use client";

import {Archive, ArrowDownToLine, ChevronsCollapseUpRight, ChevronsExpandUpRight} from "@gravity-ui/icons";
import {Button, Tooltip} from "@heroui/react";
import {useCallback, useEffect, useRef, useState} from "react";
import * as pdfjsLib from "pdfjs-dist";
import * as XLSX from "xlsx";

import {archiveFile, versionPreviewUrl, versionUrl} from "../../lib/artifacts";
import {workspaceApi} from "../../lib/api";
import {docxToHtml} from "../../lib/docx-preview";
import {Markdown} from "../chat-markdown";

import {FileIcon} from "./file-icon";
import {
  formatBytes,
  IMAGE_PREVIEW_MAX,
  isDocxFile,
  isImageFile,
  isMarkdown,
  isOfficeFile,
  isPdfFile,
  isSheetFile,
  OFFICE_PREVIEW_MAX,
  PDF_PREVIEW_MAX,
} from "./helpers";
import type {PreviewResult} from "./types";

// pdf.js renders PDFs in the browser (no reliance on the browser's built-in
// PDF plugin, which some browsers refuse to run inside iframes). Its heavy
// page rasterization runs in a worker; Next bundles the worker referenced
// this way as a static asset.
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

interface PreviewPanelProps {
  path: string | null;
  /** Bump to force a refetch of the current file. */
  nonce: number;
  /** Fetched at panel level (survives tab unmounts). */
  result: PreviewResult | null;
}

/** Image preview with loading / broken-file states (browser decodes natively). */
function ImagePreview({name, nonce, url}: {name: string; nonce: number; url: string}) {
  const [status, setStatus] = useState<"loading" | "ok" | "error">("loading");

  if (status === "error") {
    return (
      <div className="text-muted flex min-h-80 flex-col items-center justify-center gap-1 px-4 text-center text-sm">
        <span>图片加载失败，文件可能已损坏</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-80 items-center justify-center">
      {status === "loading" && <span className="text-muted text-sm">加载中…</span>}
      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated workspace URL */}
      <img
        key={`${url}#${nonce}`}
        src={url}
        alt={name}
        onLoad={() => setStatus("ok")}
        onError={() => setStatus("error")}
        className="max-h-full max-w-full rounded object-contain"
      />
    </div>
  );
}

/** Render cap per sheet — more rows would strain the DOM. */
const SHEET_MAX_ROWS = 2000;

/** Excel-style column letters from a 0-based index (0→A, 25→Z, 26→AA). */
function columnLabel(index: number): string {
  let s = "";
  let n = index;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/**
 * Spreadsheet preview (xlsx/xls/csv): fetches the ORIGINAL file and parses
 * it in the browser (SheetJS) — the user sees the actual workbook (sheets,
 * cells, formatted values) with no server-side conversion.
 */
function SheetPreview({nonce, url}: {name: string; nonce: number; url: string}) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [message, setMessage] = useState("");
  const [sheets, setSheets] = useState<{name: string; rows: string[][]; total: number}[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(url, {cache: "no-store"});
        if (!res.ok) {
          if (cancelled) return;
          const data = (await res.json().catch(() => null)) as {error?: string} | null;
          setMessage(data?.error ?? `加载失败 (${res.status})`);
          setState("error");
          return;
        }
        const wb = XLSX.read(await res.arrayBuffer(), {type: "array"});
        if (cancelled) return;
        // raw:false → Excel-formatted cell text (numbers/dates as displayed).
        const parsed = wb.SheetNames.map((sn) => {
          const rows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[sn], {header: 1, defval: ""});
          return {name: sn, rows: rows.slice(0, SHEET_MAX_ROWS), total: rows.length};
        });
        setSheets(parsed);
        setActive(0);
        setState("ready");
      } catch (e) {
        if (cancelled) return;
        setMessage(e instanceof Error ? e.message : "解析失败");
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, nonce]);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{message}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  if (state === "loading") {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">正在解析表格…</div>
    );
  }
  if (sheets.length === 0) {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">（空工作簿）</div>
    );
  }
  const sheet = sheets[active];
  const colCount = Math.max(1, ...sheet.rows.map((r) => r.length));
  const truncated = sheet.total > SHEET_MAX_ROWS;
  return (
    <div className="border-border bg-background flex h-full min-h-80 flex-col overflow-hidden rounded-md border">
      {sheets.length > 1 ? (
        <div className="border-border flex shrink-0 items-end gap-1 overflow-x-auto border-b px-2 pt-1">
          {sheets.map((s, i) => (
            <button
              key={s.name}
              type="button"
              title={s.name}
              onClick={() => setActive(i)}
              className={
                // nowrap + shrink-0 + truncate: long (Chinese) names must not
                // wrap into vertical strips or compress in the narrow panel —
                // the bar scrolls horizontally instead; the tooltip carries
                // the full name.
                i === active
                  ? "border-foreground text-foreground max-w-48 shrink-0 truncate border-b-2 rounded-t-md border px-3 py-1.5 text-xs font-medium"
                  : "text-muted hover:text-foreground max-w-48 shrink-0 truncate border-b-2 border-transparent rounded-t-md px-3 py-1.5 text-xs"
              }
            >
              {s.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="text-foreground sticky top-0 z-10 bg-surface-secondary">
            <tr>
              <th className="border-border w-12 select-none border px-2 py-1 text-right font-normal">#</th>
              {Array.from({length: colCount}, (_, ci) => (
                <th key={ci} className="border-border min-w-24 select-none border px-2 py-1 text-left font-normal">
                  {columnLabel(ci)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, ri) => (
              <tr key={ri} className="hover:bg-muted/40">
                <td className="text-muted border-border select-none border px-2 py-1 text-right">{ri + 1}</td>
                {Array.from({length: colCount}, (_, ci) => (
                  <td
                    key={ci}
                    title={row[ci] ?? ""}
                    className="border-border max-w-96 truncate whitespace-nowrap border px-2 py-1"
                  >
                    {row[ci] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {truncated ? (
        <div className="text-muted border-border shrink-0 border-t px-3 py-1 text-xs">
          仅显示前 {SHEET_MAX_ROWS} 行（共 {sheet.total} 行），完整内容请下载查看
        </div>
      ) : null}
    </div>
  );
}

/** Render cap per PDF — more pages would strain the tab while rasterizing. */
const PDF_MAX_PAGES = 100;

/** One PDF page rasterized to a canvas at the container's width. */
function PdfPage({
  pdf,
  pageNum,
  width,
}: {
  pdf: pdfjsLib.PDFDocumentProxy;
  pageNum: number;
  width: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [dims, setDims] = useState<{w: number; h: number} | null>(null);
  const [status, setStatus] = useState<"rendering" | "done" | "error">("rendering");

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(pageNum);
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const base = page.getViewport({scale: 1});
        const viewport = page.getViewport({scale: width / base.width});
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        setDims({w: canvas.width, h: canvas.height});
        const ctx = canvas.getContext("2d");
        if (!ctx || cancelled) return;
        renderTask = page.render({canvas, canvasContext: ctx, viewport});
        await renderTask.promise;
        if (!cancelled) setStatus("done");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdf, pageNum, width]);

  // The canvas must stay mounted for the whole lifetime of the effect —
  // unmounting it on "rendering" would leave the ref null and the effect
  // could never start (deadlock on the placeholder). The status badge is
  // an overlay instead.
  return (
    <div className="bg-muted/60 relative mb-3 flex items-start justify-center rounded-md">
      <canvas
        ref={canvasRef}
        style={dims ? {width: dims.w, height: dims.h} : {width: "100%", height: 256}}
        className="block rounded-md bg-white shadow-sm"
      />
      {status !== "done" ? (
        <div className="bg-white/80 text-zinc-700 absolute inset-0 flex items-center justify-center rounded-md text-xs">
          {status === "error" ? "该页渲染失败" : "渲染中…"}
        </div>
      ) : null}
    </div>
  );
}

/**
 * PDF preview rendered by pdf.js (pages rasterized to canvases). Browsers
 * without an inline PDF plugin (or with "always download PDFs" enabled)
 * would just pop a download dialog for a plain <iframe>, so we render
 * client-side. `url` may be a real .pdf or a LibreOffice-converted PDF.
 */
function PdfPreview({nonce, url}: {name: string; nonce: number; url: string}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [pdf, setPdf] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [error, setError] = useState("");

  // Track the container width so pages scale to fit the (resizable) panel.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [nonce]);

  useEffect(() => {
    let cancelled = false;
    // The LOADING TASK (not the document proxy) owns the worker: pdf.js v6
    // only exposes cleanup() on PDFDocumentProxy, which frees cached bitmaps
    // but keeps the document + worker alive — so every file switch used to
    // leak a whole loaded PDF.
    let task: pdfjsLib.PDFDocumentLoadingTask | null = null;
    // Abandon the download when the user switches files/nonce mid-flight:
    // without it, rapidly clicking through documents keeps every previous
    // fetch alive to completion.
    const ctrl = new AbortController();
    fetch(url, {cache: "no-store", signal: ctrl.signal})
      .then(async (res) => {
        if (!res.ok) throw new Error(`PDF 加载失败 (${res.status})`);
        const data = await res.arrayBuffer();
        if (data.byteLength === 0)
          throw new Error("未获取到 PDF 内容（响应为空），请点击「下载」查看");
        return data;
      })
      .then((data) => {
        task = pdfjsLib.getDocument({data});
        return task.promise;
      })
      .then((loaded) => {
        if (cancelled) {
          task?.destroy().catch(() => {});
          return;
        }
        setPdf(loaded);
        setNumPages(loaded.numPages);
      })
      .catch((e: unknown) => {
        if (cancelled || ctrl.signal.aborted) return;
        setError(e instanceof Error ? e.message : "PDF 解析失败");
      });
    return () => {
      cancelled = true;
      ctrl.abort();
      task?.destroy().catch(() => {});
    };
  }, [url, nonce]);

  if (error) {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{error}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div ref={wrapRef} className="h-full min-h-80 w-full overflow-hidden">
      {!pdf && !error && (
        <div className="text-muted flex h-full items-center justify-center text-sm">PDF 加载中…</div>
      )}
      {pdf && width > 0 && (
        <div className="h-full overflow-y-auto px-1 py-1">
          {Array.from({length: Math.min(numPages, PDF_MAX_PAGES)}, (_, i) => (
            // Math.max: the guard above only checks width > 0, and a collapsed
            // panel (width <= 12) would hand PdfPage a zero/negative scale.
            <PdfPage key={i + ":" + width} pdf={pdf} pageNum={i + 1} width={Math.max(64, width - 12)} />
          ))}
          {numPages > PDF_MAX_PAGES ? (
            <div className="text-muted py-2 text-center text-xs">
              仅渲染前 {PDF_MAX_PAGES} 页（共 {numPages} 页），完整内容请下载查看
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * .docx preview: the ORIGINAL file is parsed in the browser (mammoth →
 * HTML) — no server-side conversion, no PDF. Text, headings, lists, tables
 * and images render directly (rich formatting like fonts/margins is
 * simplified by design).
 */
function DocxPreview({nonce, url}: {name: string; nonce: number; url: string}) {
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [html, setHtml] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(url, {cache: "no-store"})
      .then(async (res) => {
        if (!res.ok) throw new Error(`文件加载失败 (${res.status})`);
        const buf = await res.arrayBuffer();
        const result = await docxToHtml(buf);
        if (cancelled) return;
        setHtml(result.value);
        setState("ok");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [url, nonce]);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>Word 文档解析失败，文件可能已损坏</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  if (state === "loading") {
    return (
      <div className="text-muted flex min-h-80 items-center justify-center text-sm">正在解析文档…</div>
    );
  }
  return (
    <div
      key={`${url}#${nonce}`}
      className="docx-preview bg-background min-h-80 rounded-md px-6 py-5 shadow-sm"
      dangerouslySetInnerHTML={{__html: html}}
    />
  );
}

/**
 * Office preview for the formats the browser can't parse natively
 * (.doc/.ppt/.pptx/.odt/.odp): the server converts to PDF on first request
 * (a few seconds), so warm the conversion with a HEAD request and show
 * progress; the PDF then renders via pdf.js. Spreadsheets use SheetPreview,
 * .docx uses DocxPreview — neither is converted.
 */
function OfficePreview({name, nonce, url}: {name: string; nonce: number; url: string}) {
  const [state, setState] = useState<"converting" | "ready" | "error">("converting");
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(url, {method: "HEAD", cache: "no-store"})
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {error?: string} | null;
          setMessage(data?.error ?? `转换失败 (${res.status})`);
          setState("error");
        } else {
          setState("ready");
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setMessage(e instanceof Error ? e.message : "转换失败");
        setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [url, nonce]);

  if (state === "error") {
    return (
      <div className="text-danger-soft-foreground bg-danger-soft flex min-h-80 flex-col items-center justify-center gap-1 rounded-md px-4 text-center text-sm">
        <span>{message}</span>
        <span className="text-xs">可点击头部「下载」按钮查看原文件</span>
      </div>
    );
  }
  return (
    <div className="relative h-full min-h-80 w-full">
      {state === "converting" && (
        <div className="text-muted absolute inset-0 flex flex-col items-center justify-center gap-1 px-4 text-center text-sm">
          <span>正在转换为 PDF，首次预览约需几秒…</span>
        </div>
      )}
      {state === "ready" && <PdfPreview name={name} nonce={nonce} url={url} />}
    </div>
  );
}

function ArchiveButton({path}: {path: string}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Tooltip delay={0}>
        <Button aria-label="保存到成果库" isIconOnly size="sm" variant="ghost" isDisabled={busy}
          onPress={async () => {
            setBusy(true);
            try {
              const version = await archiveFile(path);
              setMessage("已保存到成果库 · V" + version);
            } catch (err) {
              setMessage(err instanceof Error ? err.message : "归档失败");
            } finally {
              setBusy(false);
            }
          }}>
          <Archive className="size-4" />
        </Button>
        <Tooltip.Content placement="bottom">保存到成果库</Tooltip.Content>
      </Tooltip>
      {message && <button className="bg-surface border-border absolute top-full right-2 z-20 w-48 max-w-[calc(100%-1rem)] rounded-lg border p-2 text-xs shadow-md"
        onClick={() => setMessage("")} aria-live="polite">{message} ×</button>}
    </>
  );
}

export function PreviewPanel({nonce, path, result}: PreviewPanelProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Track the browser fullscreen state (Esc exits natively).
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void boxRef.current?.requestFullscreen().catch(() => {
        /* fullscreen unavailable (e.g. blocked) — ignore */
      });
    }
  }, []);

  // Only trust the result fetched for the currently open path + refresh generation.
  const fresh = result && result.path === path && result.nonce === nonce ? result : null;
  const current = fresh?.file ?? null;
  const error = fresh?.error ?? null;
  const loading = path != null && current == null && error == null;
  const fileName = path?.split("/").pop() ?? "";
  const isImage = isImageFile(fileName);
  const isPdf = isPdfFile(fileName);
  const isSheet = isSheetFile(fileName); // xlsx/xls/csv — in-browser, no conversion
  const isDocx = isDocxFile(fileName); // docx — parsed in-browser, no conversion
  const isOffice = isOfficeFile(fileName) && !isSheet && !isDocx; // .doc/.pptx/… → LibreOffice PDF
  const previewUrl = current?.artifactId
    ? versionPreviewUrl(current.artifactId, isOffice)
    : path ? workspaceApi.previewUrl(path, {raw: isSheet || isDocx}) : "";
  const downloadUrl = current?.artifactId
    ? versionUrl(current.artifactId)
    : path && current ? workspaceApi.downloadUrl(path) : null;
  // JSON fetch is still used for the size; unknown (0) counts as "small enough".
  const binaryTooLarge = isImage
    ? (current?.size ?? 0) > IMAGE_PREVIEW_MAX
    : isPdf
      ? (current?.size ?? 0) > PDF_PREVIEW_MAX
      : isOffice || isSheet || isDocx
        ? (current?.size ?? 0) > OFFICE_PREVIEW_MAX
        : false;

  return (
    <div ref={boxRef} className="ws-preview-box flex h-full min-h-0 flex-col">
      {path == null ? (
        <div className="text-muted flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center text-sm">
          <span>还没有选择文件</span>
          <span className="text-xs">在「目录」标签中双击文件即可预览</span>
        </div>
      ) : (
        <>
          <div className="border-border relative flex shrink-0 flex-wrap items-center gap-1 border-b p-2 @[18rem]/workspace:gap-2 @[18rem]/workspace:px-3">
            <div className="flex min-w-0 basis-full items-center gap-2 @[18rem]/workspace:flex-1">
              <FileIcon name={fileName} />
              <span className="text-foreground min-w-0 truncate text-sm font-semibold" title={fileName}>{fileName}</span>
            </div>
            <span className="text-muted shrink-0 text-xs">{formatBytes(current?.size)}</span>
            <span className="flex-1 @[18rem]/workspace:hidden" />
            {current?.version && <span className="text-muted text-xs">v{current.version}</span>}
            {current && !current.artifactId && <ArchiveButton key={path} path={path} />}
            <Tooltip delay={0}>
              <Button
                aria-label="下载文件"
                isIconOnly
                size="sm"
                variant="secondary"
                isDisabled={!downloadUrl}
                onPress={() => {if (downloadUrl) window.open(downloadUrl, "_blank", "noopener");}}
              >
                <ArrowDownToLine className="size-4" />
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">下载</span>
              </Tooltip.Content>
            </Tooltip>
            <Tooltip delay={0}>
              <Button
                aria-label={isFullscreen ? "退出全屏" : "全屏显示"}
                isIconOnly
                size="sm"
                variant="ghost"
                onPress={toggleFullscreen}
              >
                {isFullscreen ? (
                  <ChevronsCollapseUpRight className="size-4" />
                ) : (
                  <ChevronsExpandUpRight className="size-4" />
                )}
              </Button>
              <Tooltip.Content placement="bottom">
                <span className="text-xs">
                  {isFullscreen ? "退出全屏（Esc）" : "全屏显示"}
                </span>
              </Tooltip.Content>
            </Tooltip>
          </div>
          {/* A restore can change the bytes without changing the path. Reset all
              preview state, including pending renders, for each file generation. */}
          <div key={path + ":" + nonce} className="cortex-preview-canvas min-h-0 flex-1 overflow-y-auto p-2 @[22rem]/workspace:p-5">
            {loading ? (
              <div className="text-muted flex h-32 items-center justify-center text-sm">加载中…</div>
            ) : error ? (
              <div className="text-danger-soft-foreground bg-danger-soft flex h-32 items-center justify-center rounded-md px-4 text-sm">
                {error}
              </div>
            ) : isImage || isPdf || isOffice || isSheet || isDocx ? (
              binaryTooLarge ? (
                <div className="text-muted flex h-32 items-center justify-center px-4 text-center text-sm">
                  {isImage
                    ? "图片过大（超过 20MB），暂不在线预览，可下载后查看"
                    : isPdf
                      ? "PDF 过大（超过 100MB），暂不在线预览，可下载后查看"
                      : "文件过大（超过 50MB），暂不在线预览，可下载后查看"}
                </div>
              ) : isImage ? (
                <ImagePreview name={fileName} nonce={nonce} url={previewUrl} />
              ) : isSheet ? (
                <SheetPreview name={fileName} nonce={nonce} url={previewUrl} />
              ) : isDocx ? (
                <DocxPreview name={fileName} nonce={nonce} url={previewUrl} />
              ) : isOffice ? (
                <OfficePreview name={fileName} nonce={nonce} url={previewUrl} />
              ) : (
                <PdfPreview name={fileName} nonce={nonce} url={previewUrl} />
              )
            ) : current?.notice ? (
              <div className="text-muted flex h-32 items-center justify-center px-4 text-center text-sm">
                {current.notice}
              </div>
            ) : current?.content != null && isMarkdown(fileName) ? (
              <div className="cortex-paper prose-sm">
                <Markdown>{current.content}</Markdown>
              </div>
            ) : current?.content != null ? (
              <pre className="text-foreground border-border bg-background-secondary overflow-x-auto rounded-xl p-4 font-mono text-[13px] leading-6">
                {current.content}
              </pre>
            ) : (
              <div className="text-muted flex h-32 items-center justify-center text-sm">
                暂无内容
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
