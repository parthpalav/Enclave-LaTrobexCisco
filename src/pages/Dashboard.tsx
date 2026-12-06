import React, { useState, useCallback, useEffect, useRef } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useSocket } from '../hooks/useSocket';
import type { Hazard, Incident, IncidentMode, CommandResult } from '../hooks/useSocket';
import { Header } from '../components/Header';
import { ControlButtons } from '../components/ControlButtons';
import { HeatmapPanel } from '../components/heatmap/HeatmapPanel';
import { StatusPanel } from '../components/StatusPanel';
import { ConfirmationModal } from '../components/ConfirmationModal';
import { DisasterDetectionModal } from '../components/DisasterDetectionModal';
import { PublicMovementModal } from '../components/PublicMovementModal';
import { Toast } from '../components/Toast';
import type { ToastMessage } from '../components/Toast';
import { QRCodePanel } from '../components/QRCodePanel';
import { BillboardPanel } from '../components/BillboardPanel';
import { ConnectedDevicesPanel } from '../components/ConnectedDevicesPanel';
import { OperatorLogin } from '../components/OperatorLogin';
import { getOperatorToken, logout, randomId, setOperatorToken } from '../services/relay';
import { speakEmergency, stopEmergencySpeech } from '../utils/speech';

const ERROR_TEXT: Record<string, string> = {
  not_connected: 'Not connected to the relay.',
  no_acknowledgement: 'The relay did not confirm the command. Check the connection and try again.',
  storage_failed: 'The relay could not save the alert, so it was not sent.',
  forbidden: 'This session is not allowed to do that. Sign in again.',
  simulator_must_be_drill: 'The simulator can only start drills.',
  not_found: 'That alert no longer exists.',
  named_account_required: 'Live alerts need a named operator account. The shared password can only run drills.',
  invalid_phase: 'That step does not apply to this alert any more.',
  incident_cleared: 'That alert has already been cleared.',
  live_disabled: 'Live alerts are off on this relay. Run a drill, or enable live alerts with an approved venue file.',
  session_expired: 'Your session has ended. Sign in again.',
  request_id_reused: 'That retry did not match the original command. Start the action again.',
  request_expired: 'That command is too old to apply safely. Check the current state and start again.',
  invalid_request: 'The relay could not read that command. Reload the dashboard.',
  nothing_to_replace: 'The alert you meant to replace has already ended. Raise the new alert again.',
};

// Retries after a lost acknowledgement must reuse the request id, so the relay applies the action at most once.
const RETRYABLE = new Set(['no_acknowledgement', 'not_connected']);

export const Dashboard: React.FC = () => {
  const [token, setToken] = useState<string | null>(() => getOperatorToken());
  const [notice, setNotice] = useState<string | null>(null);

  const signOut = useCallback((message: string | null = null) => {
    const current = getOperatorToken();
    if (current && !message) void logout(current);
    setOperatorToken(null);
    setToken(null);
    setNotice(message);
  }, []);

  if (!token) {
    return (
      <OperatorLogin
        notice={notice}
        onSignedIn={(t) => {
          setOperatorToken(t);
          setNotice(null);
          setToken(t);
        }}
      />
    );
  }

  return <OperatorConsole token={token} onSignOut={signOut} />;
};

interface OperatorConsoleProps {
  token: string;
  onSignOut: (message?: string | null) => void;
}

const OperatorConsole: React.FC<OperatorConsoleProps> = ({ token, onSignOut }) => {
  const { isConnected, venue, incidents, devices, receipts, crowd, raiseIncident, clearIncident, setIncidentPhase } = useSocket({
    clientType: 'operator',
    token,
    onUnauthorized: () => onSignOut('Your session has expired. Sign in again.'),
  });

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isDisasterMenuOpen, setIsDisasterMenuOpen] = useState(false);
  const [isEEWOverlayOpen, setIsEEWOverlayOpen] = useState(false);
  const [isPublicMovementOpen, setIsPublicMovementOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // One pending command per action, so an answer for one action never resets another.
  const pendingRef = useRef(new Map<string, { requestId: string; issuedAt: number }>());
  const spokenRef = useRef<string | null>(null);

  const active = (['live', 'drill'] as IncidentMode[])
    .map((m) => incidents[m])
    .filter((i): i is Incident => Boolean(i && i.state === 'active'));
  const primary = active[0] || null;

  const addToast = useCallback((type: 'success' | 'error', message: string) => {
    const id = `${Date.now()}${Math.random().toString().slice(2, 5)}`;
    setToasts((prev) => [...prev, { id, type, message }]);
  }, []);

  const report = useCallback(
    (result: CommandResult, success: string) => {
      if (result.ok && result.superseded) addToast('error', 'That command was already applied, but a newer change has replaced it since.');
      else if (result.ok) addToast('success', result.changed === false ? 'Already in that state. Nothing changed.' : success);
      else addToast('error', ERROR_TEXT[result.error || ''] || `Command failed (${result.error}).`);
    },
    [addToast],
  );

  /** Same action, same request id until the relay gives a definite answer. */
  const attempt = useCallback(
    async (key: string, send: (requestId: string, issuedAt: number) => Promise<CommandResult>) => {
      const pending = pendingRef.current.get(key) || { requestId: randomId(), issuedAt: Date.now() };
      pendingRef.current.set(key, pending);
      const result = await send(pending.requestId, pending.issuedAt);
      if (!RETRYABLE.has(result.error || '')) pendingRef.current.delete(key);
      if (result.error === 'session_expired') onSignOut('Your session has ended. Sign in again.');
      return result;
    },
    [onSignOut],
  );

  // Announce each new alert once, using the same text the screens show.
  useEffect(() => {
    if (!primary) {
      spokenRef.current = null;
      stopEmergencySpeech();
      return;
    }
    const key = `${primary.id}:${primary.phase}`;
    if (spokenRef.current === key) return;
    const isUpdate = spokenRef.current?.startsWith(`${primary.id}:`);
    spokenRef.current = key;
    const point = primary.message.assemblyPoint;
    const text = isUpdate
      ? `The shaking has stopped. ${point ? `Walk calmly to ${point.name}.` : 'Follow staff directions.'}`
      : primary.message.speech;
    speakEmergency(`${primary.mode === 'drill' ? 'This is a drill. ' : ''}${text}`);
  }, [primary]);

  useEffect(() => () => stopEmergencySpeech(), []);

  // The SEISMOS simulator may only start drills, and only from our own iframe.
  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.type !== 'EEW_FLAG_E' || event.data.value !== true) return;
      const result = await raiseIncident('EARTHQUAKE', 'drill', { source: 'seismos-drill' });
      if (result.changed) report(result, 'Simulator started an earthquake drill.');
      else if (!result.ok) report(result, '');
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [raiseIncident, report]);

  const handleConfirm = async (hazard: Hazard, mode: IncidentMode, replaces?: string) => {
    setIsModalOpen(false);
    const result = await attempt(`raise:${mode}:${hazard}:${replaces || ''}`, (requestId, issuedAt) =>
      raiseIncident(hazard, mode, { requestId, issuedAt, replaces }),
    );
    if (result.error === 'active_incident_exists' && result.incident) {
      const current = result.incident;
      const label = mode === 'live' ? 'live alert' : 'drill';
      if (window.confirm(`A ${current.message.title} ${label} is active. Replace it with the new alert?`)) {
        return handleConfirm(hazard, mode, current.id);
      }
      return addToast('error', `Kept the active ${label}. Nothing changed.`);
    }
    report(result, mode === 'live' ? 'Live alert raised and saved.' : 'Drill started.');
  };

  const handleEvacuate = async (incident: Incident) => {
    const result = await attempt(`phase:${incident.id}:evacuate`, (requestId, issuedAt) =>
      setIncidentPhase(incident.id, 'evacuate', requestId, issuedAt),
    );
    report(result, 'Routes sent to every screen.');
  };

  const handleClear = async (incident: Incident) => {
    const result = await attempt(`clear:${incident.id}`, (requestId, issuedAt) =>
      clearIncident(incident.id, requestId, issuedAt),
    );
    report(result, incident.mode === 'live' ? 'Live alert cleared.' : 'Drill ended.');
  };

  return (
    <div className="h-screen w-screen bg-slate-950 text-slate-100 flex flex-col overflow-hidden font-sans select-none">
      <Toast toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />

      <ConfirmationModal
        isOpen={isModalOpen}
        onCancel={() => setIsModalOpen(false)}
        onConfirm={(hazard, mode) => handleConfirm(hazard, mode)}
        liveEnabled={Boolean(venue?.liveEnabled)}
      />
      <DisasterDetectionModal
        isOpen={isDisasterMenuOpen}
        onClose={() => setIsDisasterMenuOpen(false)}
        onEarthquakeTrigger={() => {
          setIsDisasterMenuOpen(false);
          setIsEEWOverlayOpen(true);
        }}
      />
      <PublicMovementModal isOpen={isPublicMovementOpen} onClose={() => setIsPublicMovementOpen(false)} />

      <Header
        isConnected={isConnected}
        venueName={venue?.name}
        onDisasterDetectionClick={() => setIsDisasterMenuOpen(true)}
        onSignOut={() => onSignOut()}
      />

      {venue?.isExample && (
        <div className="bg-slate-800 px-6 py-1.5 text-[11px] text-slate-300 shrink-0">
          Example venue settings are loaded. Replace <code>server/config/venue.json</code> with your venue's approved
          instructions and assembly points before a real event.
        </div>
      )}

      {active.map((incident) => {
        const delivery = receipts[incident.id];
        const isLive = incident.mode === 'live';
        return (
          <div
            key={incident.id}
            className={`px-6 py-2 flex flex-wrap items-center gap-3 text-xs border-b shrink-0 ${
              isLive ? 'bg-red-950/90 border-red-600/50 text-red-100' : 'bg-amber-950/90 border-amber-500/40 text-amber-100'
            }`}
          >
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="font-bold uppercase">{isLive ? 'Live alert' : 'Drill'}</span>
            <span>
              {incident.message.title} · raised by {incident.raisedBy} at {new Date(incident.raisedAt).toLocaleTimeString()}
              {incident.source === 'seismos-drill' && ' from the earthquake simulator'}
            </span>
            {delivery && (
              <span className="font-mono">
                {delivery.revision === incident.revision
                  ? `received ${delivery.received} · drawn on ${delivery.rendered}${
                      delivery.managed ? ` · enrolled ${delivery.managed.rendered}/${delivery.managed.expected}` : ''
                    }`
                  : 'waiting for screens'}
              </span>
            )}
            {incident.phase === 'shelter' && (
              <button
                onClick={() => handleEvacuate(incident)}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-400 hover:bg-amber-300 px-3 py-1 font-bold text-slate-950"
              >
                Shaking stopped: send routes
              </button>
            )}
            <button
              onClick={() => handleClear(incident)}
              className="ml-auto inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1 font-bold text-white"
            >
              <CheckCircle2 className="w-4 h-4" />
              {isLive ? 'Clear alert' : 'End drill'}
            </button>
          </div>
        );
      })}

      <ControlButtons
        onRaiseSOSClick={() => (isConnected ? setIsModalOpen(true) : addToast('error', ERROR_TEXT.not_connected))}
        onClearSOSClick={() => primary && handleClear(primary)}
        onPublicMovementClick={() => setIsPublicMovementOpen(true)}
        isEmergencyActive={Boolean(primary)}
      />

      <div className="flex-1 p-4 md:p-6 grid grid-cols-1 lg:grid-cols-4 gap-4 min-h-0 bg-slate-950">
        <div className="lg:col-span-3 flex flex-col min-h-0">
          <HeatmapPanel />
        </div>
        <div className="flex flex-col gap-4 min-h-0 overflow-y-auto">
          <QRCodePanel />
          <BillboardPanel />
          <ConnectedDevicesPanel devices={devices} receipts={primary ? receipts[primary.id] || null : null} />
        </div>
      </div>

      <StatusPanel
        isConnected={isConnected}
        connectedDevices={new Set(devices.map((d) => d.deviceId)).size}
        crowd={crowd}
        venueCapacity={venue?.capacity ?? 0}
      />

      {isEEWOverlayOpen && (
        <div className="fixed inset-0 z-[70] bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-6xl h-[92vh] bg-slate-900 border border-amber-500/30 rounded-3xl overflow-hidden shadow-2xl flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700 bg-slate-950/80">
              <div>
                <p className="text-[10px] uppercase tracking-[0.3em] text-amber-300">Drill only · simulated data</p>
                <h3 className="text-lg font-bold text-white">SEISMOS earthquake simulator</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsEEWOverlayOpen(false)}
                className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-700"
              >
                Close
              </button>
            </div>
            <iframe ref={iframeRef} src="/eew.html" title="Earthquake simulator (drill only)" className="w-full h-full border-0 bg-slate-950" />
          </div>
        </div>
      )}
    </div>
  );
};
