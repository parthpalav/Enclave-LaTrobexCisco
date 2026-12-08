import React, { useCallback, useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { randomId, relayBase } from '../services/relay';

interface Summary {
  id: string;
  mode: 'live' | 'drill';
  hazard: string | null;
  state: string;
  raisedBy: string | null;
  raisedAt: string | null;
  clearedBy: string | null;
  clearedAt: string | null;
  revision: number;
  venueRevision?: string | null;
  expectedDevices?: string[];
  staffActions?: number;
  evidence: 'full' | 'audit_only';
}

interface AuditEvent {
  at: string;
  action: string;
  actor?: string | null;
  revision?: number;
  incidentRevision?: number;
  phase?: string;
  note?: string;
}

interface StaffAction {
  id: string;
  action: 'acknowledge' | 'escalate';
  incidentRevision: number;
  actor: string;
  at: string;
  note: string;
}

interface ScreenDelivery {
  id: string;
  online: boolean;
  everRendered: boolean;
  lastRenderedRevision: number | null;
  byRevision: Record<string, { receivedAt: string | null; renderedAt: string | null; visibleAt: string | null; late: boolean }>;
}

interface StepResult {
  revision: number;
  step: string;
  sentAt: string;
  actor: string | null;
  held: boolean;
  screens: { expected: number; showed: number; missing: string[]; firstMs: number | null; allMs: number | null } | null;
  browsers: { received: number; showed: number; inView: number; medianMs: number | null; slowestMs: number | null };
  push: { sent: number; accepted: number; expired: number; failed: number } | null;
}

interface Timeline {
  incident: Summary | null;
  evidence: 'full' | 'audit_only';
  events: AuditEvent[];
  staffActions: StaffAction[];
  results: StepResult[] | null;
  delivery: { heldRevisions: number[]; maxRevisionsHeld: number; anonymousCountsSince: string; screens: ScreenDelivery[] } | null;
}

interface Props {
  token: string;
  helpContact: { label: string; phone: string } | null;
  /** The relay's clock, so a staff action's issuedAt is accepted whatever this computer's clock says. */
  relayNow: () => number;
  onSignOut: (message?: string | null) => void;
}

const ACTION_TEXT: Record<string, string> = {
  raise: 'Raised',
  phase: 'Moved to',
  clear: 'Cleared',
  staff_acknowledge: 'Staff acknowledged',
  staff_escalate: 'Manual escalation recorded',
  incident_exported: 'Exported',
};
const ERRORS: Record<string, string> = {
  revision_changed: 'This incident changed since you opened it. Check the latest step and act again.',
  named_account_required: 'Live incidents need a named operator account.',
  storage_failed: 'The relay could not save this. Nothing was recorded.',
  history_unavailable: 'The relay could not read its history (storage error). Alert controls still work.',
};
const time = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
const secs = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);
const STEP_TEXT = (step: string) => (step.startsWith('phase:') ? `Moved to ${step.slice(6)}` : step === 'raise' ? 'Raised' : 'All clear');

/** Per step: who was reached, how fast, and who was missed. The table a drill debrief starts from. */
const DrillResults: React.FC<{ results: StepResult[] }> = ({ results }) => (
  <section aria-label="Drill results">
    <h3 className="font-bold text-white mb-1">Results</h3>
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="text-slate-400">
          <tr>
            <th className="py-1 pr-3">Step</th>
            <th className="pr-3">Sent</th>
            <th className="pr-3">Enrolled screens</th>
            <th className="pr-3">Open phones and browsers</th>
            <th>Push notifications</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r) => (
            <tr key={r.revision} className="border-t border-slate-800 align-top">
              <td className="py-1 pr-3 font-semibold text-white">{STEP_TEXT(r.step)}</td>
              <td className="pr-3">{new Date(r.sentAt).toLocaleTimeString()}{r.actor ? ` · ${r.actor}` : ''}</td>
              <td className="pr-3">
                {!r.held ? 'no evidence kept' : !r.screens ? 'none enrolled' : (
                  <>
                    <span className={r.screens.missing.length ? 'text-amber-300' : 'text-emerald-300'}>
                      {r.screens.showed} of {r.screens.expected} showed it
                    </span>
                    {r.screens.allMs !== null ? `, all within ${secs(r.screens.allMs)}` : r.screens.firstMs !== null ? `, first after ${secs(r.screens.firstMs)}` : ''}
                    {r.screens.missing.length > 0 && <span className="block text-amber-300">missed: {r.screens.missing.join(', ')}</span>}
                  </>
                )}
              </td>
              <td className="pr-3">
                {!r.held ? '—' : r.browsers.received === 0 ? 'none open' : (
                  `${r.browsers.showed} showed it (${r.browsers.inView} in view)` +
                  (r.browsers.medianMs !== null ? `, median ${secs(r.browsers.medianMs)}, slowest ${secs(r.browsers.slowestMs)}` : '')
                )}
              </td>
              <td>
                {!r.push ? '—' : r.push.sent === 0 ? 'no phones opted in' : (
                  `${r.push.accepted} of ${r.push.sent} accepted by the push service` +
                  (r.push.expired ? `, ${r.push.expired} expired` : '') + (r.push.failed ? `, ${r.push.failed} failed` : '')
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    <p className="mt-1 text-slate-500">
      Times are from when the relay sent each step to when each screen reported it drawn. Phone, browser and push figures
      only cover this relay run; enrolled screens are kept across restarts. "Accepted" means the push service took it, not that a person saw it.
    </p>
  </section>
);

/** Past and current incidents, what each screen did with each step, and what staff did about it. */
export const IncidentHistoryPanel: React.FC<Props> = ({ token, helpContact, relayNow, onSignOut }) => {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Summary[] | null>(null);
  const [selected, setSelected] = useState<Timeline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const call = useCallback(
    async (route: string, init: RequestInit = {}) => {
      const res = await fetch(`${relayBase}/relay${route}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
      });
      if (res.status === 401) {
        onSignOut('Your session has ended. Sign in again to see incident history.');
        throw new Error('signed_out');
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `http_${res.status}`);
      return body;
    },
    [token, onSignOut],
  );
  const fail = (err: unknown) => {
    const code = (err as Error).message;
    if (code !== 'signed_out') setError(ERRORS[code] || `Could not load history (${code}).`);
  };

  const loadList = useCallback(async () => {
    setError(null);
    try {
      setList((await call('/incidents/history')).incidents);
    } catch (err) {
      fail(err);
    }
  }, [call]);

  const openIncident = async (id: string) => {
    setError(null);
    try {
      setSelected(await call(`/incidents/${id}/timeline`));
    } catch (err) {
      fail(err);
    }
  };

  useEffect(() => {
    if (open) void loadList();
  }, [open, loadList]);

  const record = async (action: 'acknowledge' | 'escalate') => {
    const incident = selected?.incident;
    if (!incident) return;
    setBusy(true);
    setError(null);
    try {
      await call(`/incidents/${incident.id}/staff-actions`, {
        method: 'POST',
        body: JSON.stringify({ action, revision: incident.revision, note, requestId: randomId(), issuedAt: relayNow() }),
      });
      setNote('');
      await openIncident(incident.id);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const exportIncident = async (id: string) => {
    try {
      const body = await call(`/incidents/${id}/export`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `incident-${id}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      fail(err);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="bg-slate-900/90 border border-slate-800 p-4 rounded-2xl flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300 hover:bg-slate-800"
      >
        <History className="w-4 h-4" /> Incident history
      </button>
      {open && (
        <div role="dialog" aria-modal="true" aria-label="Incident history" className="fixed inset-0 z-[60] bg-slate-950/90 flex items-center justify-center p-4">
          <div className="w-full max-w-5xl max-h-[90vh] overflow-y-auto bg-slate-900 border border-slate-700 rounded-2xl p-5 text-sm text-slate-200">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-bold text-white">{selected ? 'Incident timeline' : 'Incident history'}</h2>
              <div className="flex gap-2">
                {selected && (
                  <button type="button" onClick={() => setSelected(null)} className="rounded-lg border border-slate-600 px-3 py-1">
                    Back to list
                  </button>
                )}
                <button type="button" onClick={() => { setOpen(false); setSelected(null); }} className="rounded-lg border border-slate-600 px-3 py-1">
                  Close
                </button>
              </div>
            </div>
            {error && <p role="alert" className="mb-3 rounded-lg bg-rose-950/80 border border-rose-700 px-3 py-2 text-rose-100">{error}</p>}

            {!selected && list && list.length === 0 && <p className="text-slate-400">No incidents recorded yet.</p>}
            {!selected && list && list.length > 0 && (
              <table className="w-full text-left text-xs">
                <thead className="text-slate-400">
                  <tr><th className="py-1">Raised</th><th>Mode</th><th>Hazard</th><th>State</th><th>By</th><th>Staff</th><th /></tr>
                </thead>
                <tbody>
                  {list.map((i) => (
                    <tr key={i.id} className="border-t border-slate-800">
                      <td className="py-1">{time(i.raisedAt)}</td>
                      <td>{i.mode === 'live' ? 'Live' : 'Drill'}</td>
                      <td>{i.hazard ?? '—'}</td>
                      <td>{i.state}{i.evidence === 'audit_only' ? ' · audit log only' : ''}</td>
                      <td>{i.raisedBy ?? '—'}</td>
                      <td>{i.staffActions ?? '—'}</td>
                      <td><button type="button" onClick={() => openIncident(i.id)} className="underline">Open {i.hazard ?? 'incident'} {time(i.raisedAt)}</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {selected && (
              <div className="space-y-4 text-xs">
                {selected.incident && (
                  <p>
                    <strong>{selected.incident.mode === 'live' ? 'Live' : 'Drill'} {selected.incident.hazard}</strong> · {selected.incident.state} · latest
                    revision {selected.incident.revision} · venue config {selected.incident.venueRevision ?? 'unknown'}
                  </p>
                )}
                {selected.evidence === 'audit_only' && (
                  <p className="text-amber-300">Older than the relay keeps in full: only the audit log entries are left. Screen delivery evidence is gone.</p>
                )}
                <section>
                  <h3 className="font-bold text-white mb-1">Timeline</h3>
                  <ol className="space-y-1">
                    {selected.events.map((e, n) => (
                      <li key={n}>
                        {time(e.at)} · {ACTION_TEXT[e.action] || e.action}{e.phase ? ` ${e.phase}` : ''} · {e.actor ?? 'system'}
                        {e.revision != null ? ` · revision ${e.revision}` : ''}{e.incidentRevision != null ? ` · on revision ${e.incidentRevision}` : ''}
                        {e.note ? ` · "${e.note}"` : ''}
                      </li>
                    ))}
                  </ol>
                </section>
                {selected.results && selected.results.length > 0 && <DrillResults results={selected.results} />}
                {selected.delivery && (
                  <section>
                    <h3 className="font-bold text-white mb-1">Enrolled screens</h3>
                    {selected.delivery.screens.length === 0 && <p className="text-slate-400">No enrolled screens were expected for this incident.</p>}
                    <ul className="space-y-1">
                      {selected.delivery.screens.map((s) => (
                        <li key={s.id}>
                          <strong>{s.id}</strong> · {s.everRendered ? `last drew revision ${s.lastRenderedRevision}` : 'never drew this incident'} · {s.online ? 'online now' : 'offline now'}
                          {Object.entries(s.byRevision).map(([rev, r]) => (
                            <span key={rev} className="block pl-4 text-slate-400">
                              revision {rev}: received {time(r.receivedAt)}, drawn {time(r.renderedAt)}, in view {time(r.visibleAt)}{r.late ? ' (late)' : ''}
                            </span>
                          ))}
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-slate-500">
                      Evidence held for revisions {selected.delivery.heldRevisions.join(', ') || 'none'} (at most {selected.delivery.maxRevisionsHeld} per incident).
                      Counts of anonymous phones only cover the time since the relay started at {time(selected.delivery.anonymousCountsSince)}.
                      A screen receipt is what the app reported, not a person reading it.
                    </p>
                  </section>
                )}
                <section>
                  <h3 className="font-bold text-white mb-1">Staff follow-through</h3>
                  {selected.staffActions.length === 0 && <p className="text-slate-400">No staff acknowledgement or escalation recorded.</p>}
                  <ul>
                    {selected.staffActions.map((a) => (
                      <li key={a.id}>
                        {time(a.at)} · {a.action === 'acknowledge' ? 'Acknowledged' : 'Manual escalation'} by {a.actor} on revision {a.incidentRevision}
                        {a.note ? ` · "${a.note}"` : ''}
                      </li>
                    ))}
                  </ul>
                  {selected.incident && (
                    <div className="mt-2 space-y-2">
                      <label className="block">
                        Note (optional, no personal details)
                        <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} className="mt-1 w-full rounded bg-slate-800 border border-slate-600 px-2 py-1" />
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={busy} onClick={() => record('acknowledge')} className="rounded-lg bg-emerald-700 px-3 py-1 font-bold text-white">
                          Acknowledge: I have seen this and staff are responding
                        </button>
                        <button type="button" disabled={busy} onClick={() => record('escalate')} className="rounded-lg bg-amber-600 px-3 py-1 font-bold text-slate-950">
                          Record manual escalation
                        </button>
                        <button type="button" onClick={() => exportIncident(selected.incident!.id)} className="rounded-lg border border-slate-600 px-3 py-1">
                          Export (JSON)
                        </button>
                      </div>
                      <p className="text-slate-400">
                        CrowdShield does not contact anyone. Escalate by calling {helpContact ? `${helpContact.label} (${helpContact.phone})` : 'the venue escalation contact'} yourself,
                        then record it here. Both actions apply to revision {selected.incident.revision}; if the incident moves on first, you are asked to check again.
                      </p>
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
