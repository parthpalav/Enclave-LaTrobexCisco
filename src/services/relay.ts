// Talks to the Node relay. Everything goes through the page's own origin; Vite
// proxies /relay and /socket.io in development and a reverse proxy does it in production.

const TOKEN_KEY = 'crowdshield.operatorToken';
const DEVICE_KEY = 'crowdshield.deviceId';

export const relayBase = (import.meta.env.VITE_RELAY_URL as string | undefined) || '';

function safeStorage(kind: 'local' | 'session'): Storage | null {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

export function getOperatorToken(): string | null {
  return safeStorage('session')?.getItem(TOKEN_KEY) ?? null;
}

export function setOperatorToken(token: string | null): void {
  const store = safeStorage('session');
  if (!store) return;
  if (token) store.setItem(TOKEN_KEY, token);
  else store.removeItem(TOKEN_KEY);
}

// crypto.randomUUID only exists on secure origins; plain-HTTP LAN testing still needs ids.
export function randomId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// One id per screen kind: a phone page and a billboard open in the same browser (the /demo stage) are two screens.
export function getDeviceId(kind: string): string {
  const store = safeStorage('local');
  const key = `${DEVICE_KEY}.${kind}`;
  const existing = store?.getItem(key);
  if (existing) return existing;
  const id = randomId();
  store?.setItem(key, id);
  return id;
}

export interface LoginResult {
  token: string;
  name: string;
}

export async function login(name: string, password: string): Promise<LoginResult> {
  const res = await fetch(`${relayBase}/relay/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  if (res.status === 429) throw new Error('Too many failed attempts. Wait a minute and try again.');
  if (!res.ok) throw new Error('Wrong name or password.');
  return res.json();
}

/** Revokes the token on the relay. Best effort: the local token is dropped either way. */
export async function logout(token: string): Promise<void> {
  try {
    await fetch(`${relayBase}/relay/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  } catch {
    // Offline: the token still expires on its own.
  }
}

export function publicUrl(path: string): string {
  const base = (import.meta.env.VITE_PUBLIC_URL as string | undefined) || window.location.origin;
  return `${base.replace(/\/$/, '')}${path}`;
}

// ---- Enrolled screens ----

const DISPLAY_SESSION_KEY = 'crowdshield.displaySession';

export interface DisplaySession {
  deviceId: string;
  audience: 'live' | 'drill';
  session: string;
}

/** This screen's enrollment, kept in its own storage, never in the URL. */
export function getDisplaySession(): DisplaySession | null {
  try {
    const saved = JSON.parse(safeStorage('local')?.getItem(DISPLAY_SESSION_KEY) || 'null');
    return saved && typeof saved.session === 'string' ? saved : null;
  } catch {
    return null;
  }
}

export function setDisplaySession(value: DisplaySession | null): void {
  const store = safeStorage('local');
  if (!store) return;
  if (value) store.setItem(DISPLAY_SESSION_KEY, JSON.stringify(value));
  else store.removeItem(DISPLAY_SESSION_KEY);
}

/** Swaps a one-time enrollment code for this screen's session. */
export async function enrollDisplay(code: string): Promise<DisplaySession> {
  const res = await fetch(`${relayBase}/relay/displays/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'This enrollment link has expired or was already used.' : 'Enrollment failed. Try again.');
  return res.json();
}

async function operatorPost<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${relayBase}/relay${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Request failed (${res.status}).`);
  return res.json();
}

export const createEnrollment = (token: string, deviceId: string) =>
  operatorPost<{ deviceId: string; code: string; expiresAt: number }>(token, `/displays/${encodeURIComponent(deviceId)}/enrollment`);

export const revokeDisplay = (token: string, deviceId: string) =>
  operatorPost<{ ok: true }>(token, `/displays/${encodeURIComponent(deviceId)}/revoke`);

// ---- Commands awaiting a definite answer ----

const PENDING_KEY = 'crowdshield.pendingCommands';

/** A command whose answer has not arrived. Kept in this tab's session storage so a reload can still retry it safely. */
export interface PendingCommand {
  /** The sign-in that issued it. Another operator in the same tab never sees or retries it. */
  owner: string;
  key: string;
  label: string;
  event: 'incident:raise' | 'incident:phase' | 'incident:clear';
  args: Record<string, unknown>;
  requestId: string;
  issuedAt: number;
}

export function getPendingCommands(owner: string): PendingCommand[] {
  try {
    const saved = JSON.parse(safeStorage('session')?.getItem(PENDING_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((p) => p && p.owner === owner) : [];
  } catch {
    return [];
  }
}

export function setPendingCommands(list: PendingCommand[]): void {
  const store = safeStorage('session');
  if (!store) return;
  if (list.length) store.setItem(PENDING_KEY, JSON.stringify(list));
  else store.removeItem(PENDING_KEY);
}
