import { createEnrollment, publicUrl, revokeDisplay } from '../services/relay';
import React, { useState } from 'react';
import { Monitor, Copy, Check, ExternalLink } from 'lucide-react';
import type { DeviceInfo, ManagedDisplay } from '../hooks/useSocket';

interface BillboardPanelProps {
  token: string;
  displays: ManagedDisplay[];
  devices: DeviceInfo[];
  onError: (message: string) => void;
}

export const BillboardPanel: React.FC<BillboardPanelProps> = ({ token, displays, devices, onError }) => {
  const [copied, setCopied] = useState<boolean>(false);
  // One open enrollment link at a time; it is shown only here and expires on the relay after 10 minutes.
  const [link, setLink] = useState<{ deviceId: string; url: string; expiresAt: number } | null>(null);
  const online = new Set(devices.filter((d) => d.managed).map((d) => d.deviceId));

  const makeLink = async (deviceId: string) => {
    try {
      const { code, expiresAt } = await createEnrollment(token, deviceId);
      setLink({ deviceId, url: publicUrl(`/billboard?enroll=${encodeURIComponent(code)}`), expiresAt });
    } catch (err) {
      onError(`Could not create an enrollment link for ${deviceId}. ${(err as Error).message}`);
    }
  };

  const revoke = async (deviceId: string) => {
    if (!window.confirm(`Revoke ${deviceId}? It stops being an enrolled screen until it is enrolled again.`)) return;
    try {
      await revokeDisplay(token, deviceId);
      if (link?.deviceId === deviceId) setLink(null);
    } catch (err) {
      onError(`Could not revoke ${deviceId}. ${(err as Error).message}`);
    }
  };

  const billboardUrl = publicUrl('/billboard');

  const handleCopy = () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(billboardUrl).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
      });
    }
  };

  return (
    <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-2xl flex flex-col justify-between shadow-lg relative overflow-hidden group">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center space-x-2 text-slate-300 text-xs font-semibold uppercase tracking-wider">
          <Monitor className="w-4 h-4 text-cyan-400" />
          <span>Digital Billboard</span>
        </div>
        <a
          href={billboardUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-slate-400 hover:text-cyan-400 transition-colors p-1 rounded-md"
          title="Open Billboard in new tab"
        >
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>

      {displays.length > 0 && (
        <div className="mb-3 space-y-1.5">
          <p className="text-xs text-slate-400 font-medium">Enrolled screens</p>
          <ul className="space-y-1">
            {displays.map((d) => (
              <li key={d.id} className="flex items-center gap-2 rounded-lg bg-slate-950/70 border border-slate-800 px-2 py-1.5 text-[11px]">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${online.has(d.id) ? 'bg-emerald-500' : 'bg-rose-500'}`}
                  aria-hidden="true"
                />
                <span className="font-mono text-slate-200">{d.id}</span>
                <span className="text-slate-500">
                  {d.audience} · {online.has(d.id) ? 'online' : 'offline'} · {d.enrolled ? 'enrolled' : 'not enrolled'}
                </span>
                <span className="ml-auto flex gap-1">
                  <button
                    type="button"
                    onClick={() => makeLink(d.id)}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 font-semibold text-slate-200 hover:bg-slate-700"
                    aria-label={`Create a one-time enrollment link for ${d.id}`}
                  >
                    {d.enrolled ? 'Re-enroll' : 'Enroll'}
                  </button>
                  {d.enrolled && (
                    <button
                      type="button"
                      onClick={() => revoke(d.id)}
                      className="rounded-md border border-rose-800 bg-rose-950 px-2 py-0.5 font-semibold text-rose-200 hover:bg-rose-900"
                      aria-label={`Revoke ${d.id}`}
                    >
                      Revoke
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {link && (
            <div role="status" className="rounded-lg border border-cyan-800 bg-cyan-950/50 p-2 text-[11px] text-cyan-100 space-y-1">
              <p>
                Open this once on <b>{link.deviceId}</b>. It works one time, until {new Date(link.expiresAt).toLocaleTimeString()}. Enrolling replaces that screen's earlier session.
              </p>
              <input
                type="text"
                readOnly
                value={link.url}
                onClick={(e) => (e.target as HTMLInputElement).select()}
                aria-label={`One-time enrollment link for ${link.deviceId}`}
                className="w-full bg-slate-950 rounded px-1.5 py-1 font-mono text-cyan-300 outline-none"
              />
            </div>
          )}
        </div>
      )}

      <p className="text-xs text-slate-400 font-medium mb-3">
        Unenrolled billboard link (not counted as an expected screen):
      </p>

      {/* Selectable URL Input Box */}
      <div className="flex items-center space-x-2 bg-slate-950/80 border border-slate-800 p-2 rounded-xl mb-3">
        <input
          type="text"
          readOnly
          value={billboardUrl}
          onClick={(e) => (e.target as HTMLInputElement).select()}
          className="bg-transparent text-xs font-mono text-cyan-300 w-full outline-none select-all cursor-pointer"
        />
      </div>

      {/* Copy Link Button */}
      <button
        onClick={handleCopy}
        className={`w-full py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center space-x-2 transition-all cursor-pointer ${
          copied
            ? 'bg-emerald-600 text-white shadow-emerald-950/40'
            : 'bg-slate-800 hover:bg-slate-750 text-slate-200 hover:text-white border border-slate-700'
        }`}
        aria-label="Copy digital billboard URL to clipboard"
      >
        {copied ? (
          <>
            <Check className="w-4 h-4 text-emerald-200 animate-bounce" />
            <span>Copied to Clipboard!</span>
          </>
        ) : (
          <>
            <Copy className="w-4 h-4 text-cyan-400" />
            <span>Copy Link</span>
          </>
        )}
      </button>
    </div>
  );
};
