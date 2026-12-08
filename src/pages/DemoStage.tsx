import React, { useEffect, useState } from 'react';
import { createEnrollment, getDisplaySession, getOperatorToken } from '../services/relay';

// Rostered by `npm run demo` (MANAGED_DISPLAYS=stage-billboard:drill), so drill results show enrolled-screen timing.
const STAGE_BILLBOARD = 'stage-billboard';

/**
 * One screen for a pitch: the operator console, an attendee phone and a billboard side by side,
 * all on the drill channel. Each frame is the real page; nothing here is mocked.
 */
export const DemoStage: React.FC = () => {
  const [billboardSrc, setBillboardSrc] = useState('/billboard?audience=drill');

  // Once the operator signs in (same tab, so the same session storage), enroll the stage billboard the way an
  // operator would: a one-time code from the console's own API. Again if its session is lost, e.g. after .demo/ is reset.
  useEffect(() => {
    let busy = false;
    const timer = setInterval(async () => {
      const token = getOperatorToken();
      if (busy || !token || getDisplaySession()?.deviceId === STAGE_BILLBOARD) return;
      busy = true;
      try {
        setBillboardSrc(`/billboard?enroll=${encodeURIComponent((await createEnrollment(token, STAGE_BILLBOARD)).code)}`);
      } catch {
        clearInterval(timer); // not rostered here (not started with npm run demo): it stays an unenrolled screen
      } finally {
        busy = false;
      }
    }, 2000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="h-screen w-screen bg-slate-950 text-slate-200 flex flex-col p-3 gap-3 overflow-hidden">
      <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <h1 className="text-lg font-bold text-white">CrowdShield demo</h1>
        <span className="rounded-full border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 text-xs font-bold text-amber-300">Drill only · simulated crowd</span>
        <ol className="flex flex-wrap gap-x-4 text-xs text-slate-400 list-decimal list-inside">
          <li>Sign in to the console</li>
          <li>Watch the crowd climb to DANGER</li>
          <li>Raise a drill: Overcrowding</li>
          <li>Phone and billboard switch at once</li>
          <li>End the drill: all clear</li>
          <li>Open Incident history</li>
        </ol>
      </header>
      <div className="flex-1 min-h-0 grid grid-cols-[minmax(0,1fr)_auto] gap-3">
        <iframe src="/dashboard?stage" title="Operator console" className="w-full h-full rounded-xl border border-slate-700 bg-slate-950" />
        <div className="flex flex-col gap-3 min-h-0 w-[min(36vw,560px)]">
          <figure className="flex-1 min-h-0 flex flex-col items-center">
            <figcaption className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">Attendee phone</figcaption>
            <iframe
              src="/display?audience=drill"
              title="Attendee phone"
              className="flex-1 min-h-0 aspect-[9/19] rounded-[2rem] border-[6px] border-slate-700 bg-slate-950"
            />
          </figure>
          <figure className="flex flex-col">
            <figcaption className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">Billboard</figcaption>
            <iframe src={billboardSrc} title="Billboard" className="w-full aspect-video rounded-xl border border-slate-700 bg-slate-950" />
          </figure>
        </div>
      </div>
    </div>
  );
};
