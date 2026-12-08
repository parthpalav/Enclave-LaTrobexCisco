import React from 'react';
import { Smartphone, Monitor } from 'lucide-react';
import type { DeviceInfo, ReceiptSummary } from '../hooks/useSocket';

interface ConnectedDevicesPanelProps {
  devices: DeviceInfo[];
  receipts: ReceiptSummary | null;
}

export const ConnectedDevicesPanel: React.FC<ConnectedDevicesPanelProps> = ({ devices, receipts }) => {
  // Several tabs on one phone share a device id, so count devices, not sockets.
  const unique = [...new Map(devices.map((d) => [d.deviceId, d])).values()];
  const phones = unique.filter((d) => d.clientType === 'attendee').length;
  const boards = unique.filter((d) => d.clientType === 'billboard').length;

  return (
    <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-2xl flex flex-col shadow-lg">
      <div className="flex items-center justify-between mb-3 text-slate-300 text-xs font-semibold uppercase tracking-wider">
        <span>Connected screens ({unique.length})</span>
      </div>

      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="flex items-center gap-2 rounded-xl bg-slate-800/70 px-3 py-2">
          <Smartphone className="w-4 h-4 text-emerald-400" />
          <span>{phones} phones</span>
        </div>
        <div className="flex items-center gap-2 rounded-xl bg-slate-800/70 px-3 py-2">
          <Monitor className="w-4 h-4 text-cyan-400" />
          <span>{boards} billboards</span>
        </div>
      </div>

      {receipts && (
        <div className="mt-3 rounded-xl border border-slate-700 bg-slate-950/60 px-3 py-2 text-xs text-slate-300">
          <p className="font-semibold text-slate-200">Current alert delivery</p>
          <p>
            Open browsers: received {receipts.received} · drawn {receipts.rendered} · in view {receipts.visible}
          </p>
          {receipts.managed && (
            <p className={receipts.managed.missing.length ? 'text-amber-300' : 'text-emerald-300'}>
              Enrolled screens {receipts.managed.rendered}/{receipts.managed.expected} · in view {receipts.managed.visible}
              {receipts.managed.missing.length > 0 && ` · missing ${receipts.managed.missing.join(', ')}`}
            </p>
          )}
          <p className="text-[10px] text-slate-500">"Drawn" and "in view" come from the screen. Neither means a person read it; no acknowledgement is collected.</p>
        </div>
      )}

      {unique.length === 0 && (
        <p className="mt-3 text-center text-xs text-slate-500">No screens connected yet. Share the QR code or billboard link.</p>
      )}
    </div>
  );
};
