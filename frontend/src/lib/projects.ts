export type Project = {
  id: string;
  name: string;
  notes: string;
  archived: boolean;
  updatedAt: number;
  threads: {id: string; title: string; updatedAt: number}[];
  facts?: {key: string; value: string}[];
};

export function threadProject(id: string) {
  return /^(proj-[a-f0-9]{32})-[a-f0-9]{32}$/.exec(id)?.[1];
}

export function projectAt(path: string) {
  const [, first, second] = path.split("/");
  return first === "projects" && /^proj-[a-f0-9]{32}$/.test(second) ? second : threadProject(first);
}

export function currentProject() {
  return typeof window === "undefined" ? undefined : projectAt(window.location.pathname);
}

export function artifactPage(project?: string) {
  return project ? "/projects/" + project + "/artifacts" : "/artifacts";
}

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch("/agent/projects" + path, {
    method, cache: "no-store",
    headers: body ? {"Content-Type": "application/json"} : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(typeof result?.detail === "string" ? result.detail : "项目请求失败，请重试");
  return result;
}

export const projectsApi = {
  list: () => request<Project[]>(""),
  get: (id: string) => request<Project>("/" + id),
  save: (name: string, notes: string, project?: Project) =>
    request<Project>(project ? "/" + project.id : "", project ? "PUT" : "POST", {name, notes, archived: project?.archived ?? false}),
  createThread: (id: string) => request<{id: string}>("/" + id + "/threads", "POST"),
};

export type Knowledge = {
  documents: {path: string; count: number; stale: boolean; missing: boolean}[];
  candidates: string[];
  semantic: boolean;
};

export type SearchResult = {
  hits: {path: string; location: string; text: string; url: string}[];
  degraded: boolean;
};

export function knowledgeApi(id: string) {
  const base = "/" + id + "/knowledge";
  return {
    list: () => request<Knowledge>(base),
    index: (path: string) => request(base, "POST", {path}),
    remove: (path: string) => request(base, "DELETE", {path}),
    search: (query: string) => request<SearchResult>(base + "/search", "POST", {query}),
  };
}
