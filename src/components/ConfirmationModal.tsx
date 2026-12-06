import React, { useEffect, useState } from 'react';
import { AlertOctagon, X } from 'lucide-react';
import type { Hazard, IncidentMode } from '../hooks/useSocket';

interface ConfirmationModalProps {
  isOpen: boolean;
  onCancel: () => void;
  onConfirm: (hazard: Hazard, mode: IncidentMode) => void;
  liveEnabled: boolean;
}

const HAZARD_LABELS: Record<Hazard, string> = {
  OVERCROWDING: 'Overcrowding',
  EARTHQUAKE: 'Earthquake',
  FIRE: 'Fire',
  GENERAL: 'General emergency',
};

export const ConfirmationModal: React.FC<ConfirmationModalProps> = ({ isOpen, onCancel, onConfirm, liveEnabled }) => {
  const [hazard, setHazard] = useState<Hazard>('OVERCROWDING');
  const [mode, setMode] = useState<IncidentMode>('drill');

  // Every new action starts as a drill, so a live choice is never carried over by accident.
  useEffect(() => {
    if (isOpen) setMode('drill');
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn">
      <div
        className="bg-slate-900 border border-red-500/40 rounded-2xl max-w-md w-full p-6 shadow-2xl shadow-red-950/50 relative overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sos-modal-title"
      >
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-red-600 via-rose-500 to-red-600" />
        <button
          onClick={onCancel}
          className="absolute top-4 right-4 text-slate-400 hover:text-slate-200 transition-colors p-1 rounded-lg hover:bg-slate-800"
          aria-label="Close dialog"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex flex-col items-center text-center space-y-4 pt-2">
          <div className="w-14 h-14 rounded-full bg-red-950/80 border border-red-500/30 flex items-center justify-center text-red-500 shadow-inner">
            <AlertOctagon className="w-8 h-8" />
          </div>
          <h3 id="sos-modal-title" className="text-xl font-bold text-white">
            Raise an alert
          </h3>
        </div>

        <div className="mt-4 space-y-4 text-left">
          <label className="block text-xs font-semibold text-slate-300">
            Hazard
            <select
              value={hazard}
              onChange={(e) => setHazard(e.target.value as Hazard)}
              className="mt-1 w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-white"
            >
              {Object.entries(HAZARD_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>

          <fieldset className="text-xs font-semibold text-slate-300">
            <legend>Audience</legend>
            <div className="mt-1 grid grid-cols-2 gap-2">
              {(['drill', 'live'] as IncidentMode[]).map((m) => (
                <label
                  key={m}
                  className={`rounded-lg border px-3 py-2 text-sm ${
                    m === 'live' && !liveEnabled
                      ? 'cursor-not-allowed border-slate-800 text-slate-600'
                      : mode === m
                      ? m === 'live'
                        ? 'border-red-500 bg-red-950/60 text-white'
                        : 'border-amber-500 bg-amber-950/50 text-white'
                      : 'border-slate-700 text-slate-300'
                  }`}
                >
                  <input
                    type="radio"
                    name="mode"
                    value={m}
                    checked={mode === m}
                    disabled={m === 'live' && !liveEnabled}
                    onChange={() => setMode(m)}
                    className="sr-only"
                  />
                  {m === 'live' ? 'Live: everyone at the venue' : 'Drill: drill screens only'}
                </label>
              ))}
            </div>
          </fieldset>

          {!liveEnabled && (
            <p className="text-[11px] text-slate-400">
              Live alerts are off on this relay. They need <code>LIVE_ALERTS=enabled</code> and an approved venue file.
            </p>
          )}

          {mode === 'live' && (
            <p className="bg-red-950/40 border border-red-900/50 p-3 rounded-xl text-xs text-red-300">
              <strong>Live alert.</strong> Every attendee phone and billboard on the live channel will switch to emergency
              instructions now.
            </p>
          )}
        </div>

        <div className="mt-6 flex items-center space-x-3">
          <button
            onClick={onCancel}
            className="flex-1 py-3 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-semibold text-sm rounded-xl border border-slate-700 transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            onClick={() => onConfirm(hazard, mode)}
            className="flex-1 py-3 px-4 bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 text-white font-bold text-sm rounded-xl shadow-lg shadow-red-950/60 border border-red-500/50 transition-all cursor-pointer"
          >
            {mode === 'live' ? 'Raise live alert' : 'Start drill'}
          </button>
        </div>
      </div>
    </div>
  );
};
