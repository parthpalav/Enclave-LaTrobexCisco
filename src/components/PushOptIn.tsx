import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, BellOff } from 'lucide-react';
import { relayBase } from '../services/relay';

type State = 'checking' | 'unavailable' | 'install-first' | 'off' | 'on' | 'blocked' | 'working' | 'failed';

const bytes = (b64url: string) => Uint8Array.from(atob(b64url.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);
// Some browsers never answer subscribe (no push service reachable); give up rather than spin forever.
const withTimeout = <T,>(p: Promise<T>, ms = 20_000) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
const post = (route: string, body: unknown) =>
  fetch(`${relayBase}/relay/push/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Lets an attendee get alerts as phone notifications, so they arrive with this page closed. */
export const PushOptIn: React.FC<{ audience: 'live' | 'drill' }> = ({ audience }) => {
  const [state, setState] = useState<State>('checking');
  const [key, setKey] = useState<Uint8Array | null>(null);

  const register = useCallback(async () => navigator.serviceWorker.register('/push-sw.js'), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
        // iPhone and iPad only allow web push for a page added to the Home Screen.
        const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
        return setState(ios ? 'install-first' : 'unavailable');
      }
      const res = await fetch(`${relayBase}/relay/push/key`).catch(() => null);
      if (!res?.ok) return setState('unavailable');
      const serverKey = bytes((await res.json()).publicKey);
      const reg = await register();
      let sub = await reg.pushManager.getSubscription();
      // A subscription made for an older relay key can not be used: start again.
      if (sub && !sameKey(sub.options.applicationServerKey, serverKey)) {
        await sub.unsubscribe();
        sub = null;
      }
      if (cancelled) return;
      setKey(serverKey);
      if (Notification.permission === 'denied') return setState('blocked');
      if (!sub) return setState('off');
      // Re-send on every visit: the relay may have been restored, or this phone moved to the other channel.
      const saved = await post('subscriptions', { subscription: sub.toJSON(), audience }).catch(() => null);
      if (!cancelled) setState(saved?.ok ? 'on' : 'failed');
    })().catch(() => !cancelled && setState('unavailable')); // e.g. the worker can not register here: offer nothing
    return () => {
      cancelled = true;
    };
  }, [audience, register]);

  const turnOn = async () => {
    if (!key) return;
    setState('working');
    try {
      if ((await Notification.requestPermission()) !== 'granted') return setState(Notification.permission === 'denied' ? 'blocked' : 'off');
      const reg = await register();
      const sub = await withTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      const res = await post('subscriptions', { subscription: sub.toJSON(), audience });
      if (!res.ok) {
        await sub.unsubscribe();
        return setState('failed');
      }
      setState('on');
    } catch {
      setState('failed');
    }
  };

  const turnOff = async () => {
    setState('working');
    try {
      const sub = await (await register()).pushManager.getSubscription();
      if (sub) {
        await post('unsubscribe', { endpoint: sub.endpoint }).catch(() => null);
        await sub.unsubscribe();
      }
      setState('off');
    } catch {
      setState('failed');
    }
  };

  const channel = audience === 'drill' ? 'practice alerts' : 'safety alerts';
  const note = 'mt-4 max-w-xs text-xs text-slate-400';
  switch (state) {
    case 'checking':
    case 'unavailable':
      return null;
    case 'install-first':
      return <p className={note}>To get {channel} with this page closed: tap Share, then Add to Home Screen, and open CrowdShield from there.</p>;
    case 'blocked':
      return <p className={note}>Notifications are blocked for this site. Allow them in your browser settings to get {channel} with this page closed.</p>;
    case 'on':
      return (
        <div className="mt-4 flex flex-col items-center gap-1">
          <p className="flex items-center gap-2 rounded-full border border-emerald-500/40 bg-emerald-950/60 px-3 py-1 text-xs font-bold text-emerald-300">
            <BellRing className="h-4 w-4" /> This phone gets {channel} even with this page closed
          </p>
          <button type="button" onClick={turnOff} className="text-xs text-slate-500 underline">
            Turn off
          </button>
        </div>
      );
    default:
      return (
        <div className="mt-4 flex flex-col items-center gap-1">
          <button
            type="button"
            onClick={turnOn}
            disabled={state === 'working'}
            className="flex items-center gap-2 rounded-xl bg-cyan-500 px-4 py-2 text-sm font-bold text-slate-950 disabled:opacity-60"
          >
            {state === 'working' ? <BellOff className="h-4 w-4" /> : <BellRing className="h-4 w-4" />}
            {state === 'working' ? 'Setting up…' : `Alert me even when this page is closed`}
          </button>
          {state === 'failed' && <p className="text-xs text-rose-300">Could not turn on notifications. Keep this page open, and try again.</p>}
        </div>
      );
  }
};
