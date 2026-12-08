import React from 'react';
import { ShieldCheck } from 'lucide-react';
import type { Incident } from '../hooks/useSocket';

/** The explicit all-clear, worded by the venue file. Visibly different from both the alert and the idle view. */
export const AllClearScreen: React.FC<{ incident: Incident; large?: boolean }> = ({ incident, large = false }) => {
  const { message } = incident;
  const isDrill = incident.mode === 'drill';
  return (
    <main
      role="status"
      aria-live="assertive"
      className={`relative z-10 flex-1 flex flex-col items-center justify-center text-center gap-4 p-8 bg-emerald-950 border-8 border-emerald-500 rounded-3xl text-white ${large ? 'my-6' : 'min-h-screen'}`}
    >
      {isDrill && (
        <p className="rounded-xl bg-amber-500 px-3 py-2 text-sm font-black uppercase tracking-widest text-amber-950">
          Drill · this was an exercise
        </p>
      )}
      <ShieldCheck className={`${large ? 'w-24 h-24' : 'w-16 h-16'} text-emerald-300`} aria-hidden="true" />
      <h1 className={`${large ? 'text-5xl' : 'text-3xl'} font-black uppercase tracking-wider`}>{message.title}</h1>
      <h2 className={`${large ? 'text-3xl' : 'text-xl'} font-bold text-emerald-100`}>{message.headline}</h2>
      <p className={`${large ? 'text-xl' : 'text-base'} max-w-xl text-emerald-50`}>{message.body}</p>
      {message.detail && <p className="text-sm text-emerald-200">{message.detail}</p>}
      {incident.clearedAt && (
        <p className="text-xs font-mono text-emerald-300">Cleared at {new Date(incident.clearedAt).toLocaleTimeString()}</p>
      )}
    </main>
  );
};
