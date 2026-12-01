export const API_URL = import.meta.env.VITE_API_URL ?? '';
// WebSockets can't go through Netlify's proxy, so a split deploy points the socket straight at the API host.
export const SOCKET_URL = import.meta.env.VITE_SOCKET_URL ?? API_URL;

export interface User { id: string; name: string }
interface Session { token: string; user: User }

export class ApiError extends Error {
  constructor(public status: number, public body: { code?: string; message?: string }) {
    super(body.message ?? `Request failed (${status})`);
  }
}

// The access token lives only in memory; the refresh token is an httpOnly cookie the page never sees.
let token: string | null = null;
let onSignedOut = () => {};
export const setOnSignedOut = (f: () => void) => { onSignedOut = f; };
export const getToken = () => token;

const send = (method: string, path: string, body?: unknown) =>
  fetch(`${API_URL}/api${path}`, {
    method,
    credentials: 'include',
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

let refreshing: Promise<User | null> | null = null;
/** Exchanges the refresh cookie for a new access token. Concurrent callers share one request. */
export function refreshSession(): Promise<User | null> {
  refreshing ??= send('POST', '/auth/refresh')
    .then((r) => parse<Session>(r))
    .then((s) => { token = s.token; return s.user; }, () => { token = null; return null; })
    .finally(() => { refreshing = null; });
  return refreshing;
}

export async function signIn(mode: 'login' | 'register', body: Record<string, FormDataEntryValue>) {
  const s = await parse<Session>(await send('POST', `/auth/${mode}`, body));
  token = s.token;
  return s.user;
}

export async function signOut() {
  await send('POST', '/auth/logout').catch(() => {});
  token = null;
}

/** Authenticated request; on an expired access token it refreshes once and retries. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res = await send(method, path, body);
  if (res.status === 401 && token) {
    if (await refreshSession()) res = await send(method, path, body);
    else onSignedOut();
  }
  return parse<T>(res);
}
