import { useEffect, useState, useCallback, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { getDeviceId, randomId, relayBase } from '../services/relay';

export type CrowdStatus = 'SAFE' | 'WARNING' | 'DANGER' | 'UNKNOWN';

export interface CrowdState {
  count: number | null;
  capacity: number;
  status: CrowdStatus;
  freshness: 'live' | 'stale' | 'unavailable';
  source: { kind: 'camera' | 'simulated'; cameraId: string | null } | null;
  capturedAt: string | null;
  ageSeconds: number | null;
  staleAfterSeconds: number;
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
  received: number;
  rendered: number;
  byType: Record<string, { received: number; rendered: number }>;
}

export interface CommandResult {
  ok: boolean;
  error?: string;
  changed?: boolean;
  incident?: Incident;
}

export interface UseSocketOptions {
  clientType: ClientType;
  audience?: IncidentMode;
  token?: string | null;
  onUnauthorized?: () => void;
}

type IncidentsByMode = Record<IncidentMode, Incident | null>;

const COMMAND_TIMEOUT_MS = 5000;
const socketUrl = (import.meta.env.VITE_SOCKET_URL as string | undefined) || relayBase || undefined;

export function useSocket({ clientType, audience = 'live', token = null, onUnauthorized }: UseSocketOptions) {
  const [isConnected, setIsConnected] = useState(false);
  const [venue, setVenue] = useState<VenueInfo | null>(null);
  const [incidents, setIncidents] = useState<IncidentsByMode>({ live: null, drill: null });
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [receipts, setReceipts] = useState<Record<string, ReceiptSummary>>({});
  const [crowd, setCrowd] = useState<CrowdState | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    if (clientType === 'operator' && !token) return;

    const socket = io(socketUrl, {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 1000,
      auth: clientType === 'operator' ? { token } : { clientType, audience, deviceId: getDeviceId() },
    });
    socketRef.current = socket;

    const acknowledge = (incident: Incident) => {
      if (clientType !== 'operator' && incident.state === 'active') {
        socket.emit('incident:receipt', { incidentId: incident.id, stage: 'received' });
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

    socket.on('crowd-state', (state: CrowdState) => setCrowd(state));

    return () => {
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
    (hazard: Hazard, mode: IncidentMode, source: Incident['source'] = 'manual') =>
      command('incident:raise', { hazard, mode, source, requestId: randomId() }),
    [command],
  );

  const clearIncident = useCallback((incidentId: string) => command('incident:clear', { incidentId }), [command]);

  const reportRendered = useCallback((incident: Incident) => {
    socketRef.current?.emit('incident:receipt', { incidentId: incident.id, stage: 'rendered' });
  }, []);

  const ownIncident = incidents[audience];
  const activeIncident = ownIncident && ownIncident.state === 'active' ? ownIncident : null;

  return {
    isConnected,
    venue,
    incidents,
    activeIncident,
    devices,
    receipts,
    // Without a connection the last crowd reading cannot be trusted.
    crowd: isConnected ? crowd : null,
    raiseIncident,
    clearIncident,
    reportRendered,
  };
}
