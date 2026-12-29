export type Connector = {
  id: string;
  repository: string;
  projectId: string | null;
  authenticated: boolean;
  plans: number;
};

export type IssueSource = {
  repository: string;
  url: string;
  since: string;
  fetchedAt: string;
  updated: number;
  created: number;
  closed: number;
  openAmongUpdated: number;
  incomplete: boolean;
  issueNumbers?: number[];
};

export type Preview = IssueSource & {
  issues: {number: number; title: string; state: string; url: string}[];
};

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch("/agent/connectors" + path, {
    method, cache: "no-store",
    headers: body ? {"Content-Type": "application/json"} : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(typeof result?.detail === "string" ? result.detail : "连接请求失败，请重试");
  return result;
}

export const connectorsApi = {
  list: () => request<Connector[]>(""),
  connect: (repository: string, projectId: string | null, token: string) =>
    request<{id: string; preview: Preview}>("/github", "POST", {repository, projectId, token}),
  preview: (id: string) => request<Preview>("/" + id + "/preview", "POST"),
  revoke: (id: string) => request<{paused: number}>("/" + id, "DELETE"),
};
