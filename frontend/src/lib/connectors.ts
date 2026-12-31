export const sourceLabels = {github: "GitHub", csv: "CSV", json: "JSON"};
export type ConnectorKind = keyof typeof sourceLabels;

export type Connector = {
  id: string;
  name: string;
  kind: ConnectorKind;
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

export type IssuePreviewData = IssueSource & {
  issues: {number: number; title: string; state: string; url: string}[];
};

export type TableSource = {
  name: string;
  kind: "csv" | "json";
  url: string;
  path: string;
  rowCount: number;
  columnCount: number;
  sampleCount: number;
  clipped: boolean;
  fetchedAt: string;
  digest: string;
};

export type TablePreviewData = TableSource & {
  columns: {name: string; missing: number; sum?: string; min?: string; max?: string}[];
  rows: string[][];
};

export type Preview = IssuePreviewData | TablePreviewData;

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
  connectTable: (settings: {
    kind: "csv" | "json"; name: string; url: string; path: string; projectId: string | null; token: string;
  }) => request<{id: string; preview: TablePreviewData}>("/table", "POST", settings),
  preview: (id: string) => request<Preview>("/" + id + "/preview", "POST"),
  revoke: (id: string) => request<{paused: number}>("/" + id, "DELETE"),
};
