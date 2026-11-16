/**
 * Frontend auth client. Talks to the Mastra server over the same-origin
 * `/auth/*` + `/workspace/*` routes (proxied by vite in dev). Session state
 * rides an HttpOnly `cortex_token` cookie, so the browser attaches it to every
 * request automatically — no per-request token plumbing needed.
 */

export interface UserInfo {
  id: string;
  name: string;
  createdAt?: string;
}

type Listener = (user: UserInfo | null) => void;

const listeners = new Set<Listener>();
let current: UserInfo | null = null;

function emit() {
  for (const l of listeners) l(current);
}

/** Subscribe to session changes. Returns an unsubscribe fn. */
export function onAuthChange(fn: Listener): () => void {
  listeners.add(fn);
  fn(current);
  return () => listeners.delete(fn);
}

export function getAuthUser(): UserInfo | null {
  return current;
}

function setUser(u: UserInfo | null) {
  current = u;
  emit();
}

async function call(path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: init?.headers ?? {},
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error((body as { error?: string }).error ?? `request failed (${res.status})`);
  }
  return body;
}

/** Check the current session on startup. */
export async function loadSession(): Promise<UserInfo | null> {
  try {
    const body = (await call('/auth/me')) as { user: UserInfo | null };
    setUser(body.user);
    return body.user;
  } catch {
    setUser(null);
    return null;
  }
}

export async function register(input: {
  username: string;
  password: string;
  name?: string;
}): Promise<UserInfo> {
  const body = (await call('/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })) as { user: UserInfo };
  setUser(body.user);
  return body.user;
}

export async function login(input: {
  username: string;
  password: string;
}): Promise<UserInfo> {
  const body = (await call('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })) as { user: UserInfo };
  setUser(body.user);
  return body.user;
}

export async function logout(): Promise<void> {
  await call('/auth/logout', { method: 'POST' });
  setUser(null);
}

/** Upload a file into the current user's workspace. */
export async function uploadFile(file: File): Promise<{ path: string; bytes: number }> {
  const form = new FormData();
  form.append('file', file);
  const body = (await call('/workspace/me/files', { method: 'POST', body: form })) as {
    path: string;
    bytes: number;
  };
  return body;
}

/** List files in the current user's workspace. */
export async function listFiles(): Promise<{ name: string; size: number }[]> {
  const body = (await call('/workspace/me/files')) as { files: { name: string; size: number }[] };
  return body.files;
}
