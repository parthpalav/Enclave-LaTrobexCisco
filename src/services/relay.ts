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

export function getDeviceId(): string {
  const store = safeStorage('local');
  const existing = store?.getItem(DEVICE_KEY);
  if (existing) return existing;
  const id = randomId();
  store?.setItem(DEVICE_KEY, id);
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
