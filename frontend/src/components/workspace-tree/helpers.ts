import type {WorkspaceTreeNode} from "../../lib/api";
import type {WsNode} from "./types";

/** Auto-refresh cadence while the panel is open (agent writes files mid-run). */
export const POLL_INTERVAL_MS = 15_000;

/**
 * Synthetic root row: the workspace's home directory. Real node ids are
 * workspace-relative paths (never starting with "/"), so this id cannot
 * collide with an actual file or folder.
 */
export const HOME_DIR_ID = "/home";

/** Parent key of a node id; top-level entries resolve to the synthetic home root. */
export function parentKeyOf(id: string): string {
  const idx = id.lastIndexOf("/");
  return idx > 0 ? id.slice(0, idx) : HOME_DIR_ID;
}

/** Translate the backend's English error strings for the create endpoints. */
export function mapCreateError(message: string): string {
  if (/already exists/i.test(message)) return "同名文件或文件夹已存在";
  if (/invalid/i.test(message)) return "名称不合法（不能包含 / \\ 或 :）";
  if (/escape/i.test(message)) return "无效的路径";
  return message;
}

/** Translate the backend's English error strings for the move endpoint. */
export function mapMoveError(message: string): string {
  if (/target already exists/i.test(message)) return "目标位置已存在同名项";
  if (/target parent not found/i.test(message)) return "目标目录不存在";
  if (/own subtree/i.test(message)) return "不能移动到自身的子目录";
  if (/not found/i.test(message)) return "文件或文件夹已不存在";
  if (/workspace root/i.test(message)) return "不能移动工作区根目录";
  return message;
}

/** Translate the backend's English error strings for the delete endpoint. */
export function mapDeleteError(message: string): string {
  if (/not found/i.test(message)) return "文件或文件夹已不存在";
  return message;
}

export function toWsNodes(nodes: WorkspaceTreeNode[], parent = ""): WsNode[] {
  return nodes.map((node) => {
    const id = parent ? `${parent}/${node.name}` : node.name;
    return {
      id,
      name: node.name,
      type: node.type,
      size: node.size,
      expanded: node.expanded,
      children: node.children?.length ? toWsNodes(node.children, id) : undefined,
    };
  });
}

/** Directories the server asked to start expanded (upper levels). */
export function collectDefaultExpanded(nodes: WsNode[]): string[] {
  const out: string[] = [];
  const walk = (list: WsNode[]) => {
    for (const node of list) {
      if (node.type !== "dir" || !node.children?.length) continue;
      if (node.expanded) out.push(node.id);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** A dropped file with the folder path it should be written under. */
export type DroppedItem = {file: File; relPath: string};

/** Minimal structural type for the (deprecated but universal) FileSystemEntry API. */
export interface FsEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file: (cb: (f: File) => void, err?: (e: Error) => void) => void;
  createReader: () => {
    readEntries: (cb: (entries: FsEntry[]) => void, err?: (e: Error) => void) => void;
  };
}

/**
 * Flatten a dropped FileSystemEntry (file or directory) into (file, relPath)
 * pairs, recursing into directories so OS folder drags keep their structure.
 */
export function entryToFiles(entry: FsEntry, prefix = ""): Promise<DroppedItem[]> {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file((f) => resolve([{file: f, relPath: `${prefix}${f.name}`}]), () => resolve([]));
      return;
    }
    if (!entry.isDirectory) {
      resolve([]);
      return;
    }
    const reader = entry.createReader();
    const all: FsEntry[] = [];
    const drain = () =>
      reader.readEntries(
        (batch) => {
          if (!batch.length) {
            Promise.all(all.map((en) => entryToFiles(en, `${prefix}${entry.name}/`))).then(
              (lists) => resolve(lists.flat()),
            );
          } else {
            all.push(...batch);
            drain(); // readEntries caps at 100 entries per call
          }
        },
        () => resolve([]),
      );
    drain();
  });
}

export function formatBytes(size?: number): string {
  if (size == null) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function isMarkdown(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

export function isImageFile(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(name);
}

export function isPdfFile(name: string): boolean {
  return /\.pdf$/i.test(name);
}

export function isOfficeFile(name: string): boolean {
  return /\.(docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(name);
}

/** Spreadsheets we can render natively in the browser (SheetJS) — no
 *  server-side conversion, so the preview shows the original file. */
export function isSheetFile(name: string): boolean {
  return /\.(xlsx?|csv|tsv)$/i.test(name);
}

/** .docx renders natively in the browser (mammoth → HTML) — no conversion.
 *  Other Office formats (.doc/.pptx/…) still go through the LibreOffice PDF
 *  path, then render via pdf.js. */
export function isDocxFile(name: string): boolean {
  return /\.docx$/i.test(name);
}

/** Binary previews above these sizes would strain the browser tab. */
export const IMAGE_PREVIEW_MAX = 20 * 1024 * 1024;
export const PDF_PREVIEW_MAX = 100 * 1024 * 1024;
export const OFFICE_PREVIEW_MAX = 50 * 1024 * 1024;
