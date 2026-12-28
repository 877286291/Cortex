import {currentProject, threadProject} from "./projects";
import type {WorkspaceFilePreview} from "./api";

export const sources = {
  write: "Agent 写入", edit: "Agent 编辑", present: "Agent 交付",
  manual: "手动归档", upload: "上传覆盖", restore: "恢复版本", backup: "覆盖前备份",
};
export type Version = {
  id: number;
  path: string;
  version: number;
  size: number;
  createdAt: number;
  source: keyof typeof sources;
  restoredFrom: number | null;
  threadId: string;
  runId: string;
};

export const ARCHIVE_CHANGED = "cortex:archive-changed";
export const FILE_RESTORED = "cortex:file-restored";
const base = "/agent/artifacts";
function scoped(url: string, thread?: string) {
  const project = thread ? threadProject(thread) : currentProject();
  return project ? url + (url.includes("?") ? "&" : "?") + "project=" + project : url;
}

export const versionUrl = (id: number, thread?: string) => scoped(base + "/" + id, thread);
export const versionPreviewUrl = (id: number, office: boolean) =>
  scoped(base + "/" + id + (office ? "/pdf" : "?inline=1"));

export type ArtifactRef = {version: number; artifactId?: number};
export async function artifactPreview(path: string, {version, artifactId}: ArtifactRef) {
  const query = new URLSearchParams({path});
  if (artifactId) query.set("artifactId", String(artifactId));
  const file = await request<WorkspaceFilePreview & Required<ArtifactRef>>(
    scoped(base + "/preview/" + version + "?" + query), "GET",
  );
  // A missing id would make the binary preview and download use the live path.
  if (!Number.isSafeInteger(file.artifactId) || file.artifactId <= 0 || file.version !== version ||
      (artifactId !== undefined && file.artifactId !== artifactId)) {
    throw new Error("无法确认归档版本，请刷新后重试");
  }
  return file;
}

async function request<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method, cache: "no-store",
    headers: body ? {"Content-Type": "application/json"} : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(typeof data?.detail === "string" ? data.detail : "无法访问成果库，请稍后重试");
  return data;
}

export const listVersions = (task?: {threadId: string; runId: string}) => {
  const query = task ? "?" + new URLSearchParams({thread: task.threadId, run: task.runId}) : "";
  return request<{versions: Version[]}>(scoped(base + query, task?.threadId), "GET");
};
export const removeArtifact = (id: number) => request(versionUrl(id), "DELETE");
export const restoreVersion = (id: number, latestId: number) =>
  request<{version: number}>(scoped(base + "/" + id + "/restore"), "POST", {latestId});

export async function archiveFile(path: string) {
  const data = await request<{version: number}>(scoped(base), "POST", {path});
  window.dispatchEvent(new Event(ARCHIVE_CHANGED));
  return data.version;
}

export function groupVersions(rows: Version[]) {
  const groups = new Map<string, Version[]>();
  for (const row of rows) {
    const group = groups.get(row.path);
    if (group) group.push(row);
    else groups.set(row.path, [row]);
  }
  return [...groups.values()];
}

export const compareVersion = (id: number) =>
  request<{lines: string[]}>(scoped(base + "/" + id + "/changes"), "GET");
