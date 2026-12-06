import { useEffect, useState, useCallback, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { getDeviceId, randomId, relayBase } from '../services/relay';

export type CrowdStatus = 'SAFE' | 'WARNING' | 'DANGER' | 'UNKNOWN';

export interface CrowdState {
  count: number | null;
  /** Capacity of the area the camera covers; null when none is configured. */
  capacity: number | null;
  scope: 'venue' | 'zone';
  scopeName: string;
  status: CrowdStatus;
  /** Only 'live' is current data from a real camera. */
  freshness: 'live' | 'stale' | 'unavailable' | 'recording' | 'simulated';
  source: { kind: 'camera' | 'recording' | 'simulated'; cameraId: string | null } | null;
  capturedAt: string | null;
  ageSeconds: number | null;
  staleAfterSeconds: number;
  /** Why there is no current reading, e.g. engine_unreachable or camera_capture_lost. */
  reason?: string;
}
export type Hazard = 'OVERCROWDING' | 'EARTHQUAKE' | 'FIRE' | 'GENERAL';
export type IncidentMode = 'live' | 'drill';
export type ClientType = 'operator' | 'attendee' | 'billboard';

export interface AssemblyPoint {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  accessible?: boolean;
  note?: string;
}

export interface HelpContact {
  label: string;
  phone: string;
}

export interface VenueInfo {
  id: string;
  name: string;
  isExample: boolean;
  /** False until the relay runs with LIVE_ALERTS=enabled and an approved venue file. */
  liveEnabled: boolean;
  capacity: number;
  assemblyPoints: AssemblyPoint[];
  helpContact: HelpContact | null;
}

export interface IncidentMessage {
  title: string;
  headline: string;
  body: string;
  detail: string;
  speech: string;
  venueName: string;
  /** Version of the venue file this wording and route came from. */
  venueRevision?: string;
  assemblyPoint: AssemblyPoint | null;
  helpContact: HelpContact | null;
}

export interface Incident {
  id: string;
  venueId: string;
  revision: number;
  state: 'active' | 'cleared';
  mode: IncidentMode;
  hazard: Hazard;
  source: 'manual' | 'seismos-drill';
  raisedBy: string;
  raisedAt: string;
  clearedBy: string | null;
  clearedAt: string | null;
  /** Earthquakes start in 'shelter' (stay put); routes show only once an operator moves it to 'evacuate'. */
  phase: 'shelter' | 'evacuate';
  message: IncidentMessage;
}

export interface DeviceInfo {
  id: string;
  deviceId: string;
  clientType: 'attendee' | 'billboard';
  audience: IncidentMode;
  connectedAt: string;
}

export interface ReceiptSummary {
  incidentId: string;
  revision: number;
  state: Incident['state'];
  received: number;
  rendered: number;
  byType: Record<string, { received: number; rendered: number }>;
  /** Enrolled screens: how many were expected and which have not shown this revision. */
  managed?: { expected: number; rendered: number; missing: string[] };
}

export interface CommandResult {
  ok: boolean;
  error?: string;
  changed?: boolean;
  /** The retried request had already committed, but a newer change has replaced it since. */
  superseded?: boolean;
  incident?: Incident;
}

export interface RaiseOptions {
  source?: Incident['source'];
  /** Reuse the same id when retrying the same action, so the relay applies it at most once. */
  requestId?: string;
  /** When the action was first issued; retries keep the original time. */
  issuedAt?: number;
  /** Id of the active incident this one deliberately replaces. */
  replaces?: string;
}

export interface UseSocketOptions {
  clientType: ClientType;
  audience?: IncidentMode;
  token?: string | null;
  onUnauthorized?: () => void;
}

type IncidentsByMode = Record<IncidentMode, Incident | null>;

const COMMAND_TIMEOUT_MS = 5000;
// The relay re-sends crowd state every 2 s; silence longer than this means the reading can no longer be trusted.
const CROWD_SILENCE_MS = 6000;
const socketUrl = (import.meta.env.VITE_SOCKET_URL as string | undefined) || relayBase || undefined;

export function useSocket({ clientType, audience = 'live', token = null, onUnauthorized }: UseSocketOptions) {
  const [isConnected, setIsConnected] = useState(false);
  const [venue, setVenue] = useState<VenueInfo | null>(null);
  const [incidents, setIncidents] = useState<IncidentsByMode>({ live: null, drill: null });
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [receipts, setReceipts] = useState<Record<string, ReceiptSummary>>({});
  const [crowd, setCrowd] = useState<CrowdState | null>(null);
  const crowdHeardAt = useRef(0);

  const socketRef = useRef<Socket | null>(null);
  const renderedRef = useRef(new Set<string>());
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    if (clientType === 'operator' && !token) return;

    // A new audience or session starts empty: nothing from the previous one may carry over.
    setIncidents({ live: null, drill: null });
    renderedRef.current.clear();
    // Enrolled billboards are opened with ?device=<id>&key=<key> from MANAGED_DISPLAYS.
    const params = new URLSearchParams(window.location.search);
    const managed = clientType === 'billboard' && params.get('device') && params.get('key');
    const socket = io(socketUrl, {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 1000,
      auth:
        clientType === 'operator'
          ? { token }
          : managed
            ? { clientType, audience, deviceId: params.get('device'), deviceKey: params.get('key') }
            : { clientType, audience, deviceId: getDeviceId() },
    });
    socketRef.current = socket;

    // Displays confirm every revision they receive, including the clear.
    const acknowledge = (incident: Incident) => {
      if (clientType === 'operator') return;
      socket.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'received' });
      // After a reconnect the alert stays mounted, so repeat the rendered report it already made.
      if (renderedRef.current.has(`${incident.id}:${incident.revision}`)) {
        socket.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
      }
    };

    // Ignore anything older than what we already hold, so late or reordered
    // messages can never resurrect a cleared alert or hide a new one.
    const apply = (incident: Incident) => {
      setIncidents((prev) => {
        const held = prev[incident.mode];
        if (held && held.revision >= incident.revision) return prev;
        return { ...prev, [incident.mode]: incident };
      });
      acknowledge(incident);
    };

    socket.on('connect', () => setIsConnected(true));
    socket.on('disconnect', () => setIsConnected(false));
    socket.on('connect_error', (err) => {
      setIsConnected(false);
      if (err.message === 'unauthorized' || err.message === 'wrong_venue') {
        socket.disconnect();
        unauthorizedRef.current?.();
      }
    });

    socket.on('session-ended', () => {
      socket.disconnect();
      unauthorizedRef.current?.();
    });
    socket.on('session', (session: { venue: VenueInfo }) => setVenue(session.venue));
    socket.on('incident-snapshot', (list: Incident[]) => {
      // The snapshot is authoritative: it replaces whatever this screen held before reconnecting.
      const next: IncidentsByMode = { live: null, drill: null };
      for (const incident of list) next[incident.mode] = incident;
      setIncidents(next);
      list.forEach(acknowledge);
    });
    socket.on('incident', apply);
    socket.on('devices', (list: DeviceInfo[]) => Array.isArray(list) && setDevices(list));
    socket.on('incident-receipts', (summary: ReceiptSummary) =>
      setReceipts((prev) => ({ ...prev, [summary.incidentId]: summary })),
    );

    socket.on('crowd-state', (state: CrowdState) => {
      crowdHeardAt.current = Date.now();
      setCrowd(state);
    });
    // A socket can stay open while the relay stops talking; drop the reading rather than keep showing it.
    const silenceTimer = window.setInterval(() => {
      if (crowdHeardAt.current && Date.now() - crowdHeardAt.current > CROWD_SILENCE_MS) {
        crowdHeardAt.current = 0;
        setCrowd(null);
      }
    }, 1000);

    return () => {
      window.clearInterval(silenceTimer);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [clientType, audience, token]);

  const command = useCallback((event: string, data: Record<string, unknown>): Promise<CommandResult> => {
    const socket = socketRef.current;
    if (!socket || !socket.connected) return Promise.resolve({ ok: false, error: 'not_connected' });
    return new Promise((resolve) => {
      socket.timeout(COMMAND_TIMEOUT_MS).emit(event, data, (err: Error | null, res: CommandResult) => {
        resolve(err ? { ok: false, error: 'no_acknowledgement' } : res);
      });
    });
  }, []);

  const raiseIncident = useCallback(
    (hazard: Hazard, mode: IncidentMode, { source = 'manual', requestId = randomId(), issuedAt = Date.now(), replaces }: RaiseOptions = {}) =>
      command('incident:raise', { hazard, mode, source, requestId, issuedAt, replaces }),
    [command],
  );

  const clearIncident = useCallback(
    (incidentId: string, requestId: string = randomId(), issuedAt: number = Date.now()) =>
      command('incident:clear', { incidentId, requestId, issuedAt }),
    [command],
  );

  const setIncidentPhase = useCallback(
    (incidentId: string, phase: Incident['phase'], requestId: string = randomId(), issuedAt: number = Date.now()) =>
      command('incident:phase', { incidentId, phase, requestId, issuedAt }),
    [command],
  );

  const reportRendered = useCallback((incident: Incident) => {
    renderedRef.current.add(`${incident.id}:${incident.revision}`);
    socketRef.current?.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  }, []);

  const ownIncident = incidents[audience];
  const activeIncident = ownIncident && ownIncident.state === 'active' ? ownIncident : null;

  return {
    isConnected,
    venue,
    incidents,
    /** This screen's latest incident, active or cleared, so the clear can be confirmed as shown too. */
    ownIncident,
    activeIncident,
    devices,
    receipts,
    // Without a connection the last crowd reading cannot be trusted.
    crowd: isConnected ? crowd : null,
    raiseIncident,
    clearIncident,
    setIncidentPhase,
    reportRendered,
  };
}
