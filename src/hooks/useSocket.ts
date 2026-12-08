import { useEffect, useState, useCallback, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { getDeviceId, randomId, relayBase } from '../services/relay';
import type { DisplaySession } from '../services/relay';

export type CrowdStatus = 'SAFE' | 'WARNING' | 'DANGER' | 'UNKNOWN';

export interface CrowdState {
  count: number | null;
  /** Capacity of the area the camera covers; null when none is configured. */
  capacity: number | null;
  scope: 'venue' | 'zone';
  scopeName: string;
  status: CrowdStatus;
  /** Only 'live' is current data from the approved camera; 'unverified' is a camera the venue config has not bound. */
  freshness: 'live' | 'unverified' | 'stale' | 'unavailable' | 'recording' | 'simulated';
  /** 'partial': the camera sees only part of its area, so the count is a lower bound. */
  coverage: 'full' | 'partial';
  venueRevision: string | null;
  source: {
    kind: 'camera' | 'recording' | 'simulated';
    cameraId: string | null;
    fingerprint?: string | null;
    generation?: string | null;
    observationKey?: string | null;
  } | null;
  capturedAt: string | null;
  processedAt: string | null;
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
  /** Set when assemblyPoint is not step-free: the step-free destination to offer alongside it. */
  accessibleAlternative?: AssemblyPoint | null;
  helpContact: HelpContact | null;
  /** Set on the all-clear message: how long screens show it after the clear. */
  showForSeconds?: number;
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
  /** Set by the relay at clear: when screens stop showing the all-clear. */
  allClearUntil?: string | null;
  /** Earthquakes start in 'shelter' (stay put); routes show only once an operator moves it to 'evacuate'. */
  phase: 'shelter' | 'evacuate';
  /** The wording for the current phase (or the all-clear once cleared), chosen by the relay. Render this, never a local guess. */
  message: IncidentMessage;
  /** Enrolled screens this incident was raised for. */
  expectedDevices?: string[];
}

export interface DeviceInfo {
  id: string;
  deviceId: string;
  clientType: 'attendee' | 'billboard';
  audience: IncidentMode;
  /** An enrolled screen from MANAGED_DISPLAYS. */
  managed: boolean;
  connectedAt: string;
}

export interface ReceiptSummary {
  incidentId: string;
  revision: number;
  state: Incident['state'];
  /** Anonymous browsers only. "rendered" means the app drew it, not that a person saw it. */
  received: number;
  rendered: number;
  byType: Record<string, { received: number; rendered: number }>;
  /** Drawn while the page was in view. Still not a person acknowledging it. */
  visible: number;
  /** Enrolled screens: the roster fixed at raise, how many drew this revision, which have not, and which drew it only after it was replaced. */
  managed?: { expected: number; rendered: number; visible: number; missing: string[]; late: string[]; offline?: string[] };
  /** The same result for each revision of this incident the relay still holds, oldest first. */
  revisions?: Omit<ReceiptSummary, 'incidentId' | 'state' | 'revisions'>[];
}

/** A rostered screen from MANAGED_DISPLAYS and whether it holds a session. */
export interface ManagedDisplay {
  id: string;
  audience: IncidentMode;
  enrolled: boolean;
  enrolledAt: string | null;
  enrolledBy: string | null;
}

export interface CommandResult {
  ok: boolean;
  error?: string;
  changed?: boolean;
  /** This answer is the saved outcome of an earlier attempt with the same request id (its first answer was lost). */
  replayed?: boolean;
  /** The retried request had already committed, but a newer change has replaced it since. */
  superseded?: boolean;
  incident?: Incident;
}

export type CommandEvent = 'incident:raise' | 'incident:phase' | 'incident:clear';

/** One command attempt. Retries of the same action reuse both, so the relay applies it at most once. */
export interface CommandEnvelope {
  requestId: string;
  /** When the action was first issued, on the relay's clock (see relayNow). */
  issuedAt: number;
}

// Must match the relay's COMMAND_VERSION; the relay refuses other versions with unsupported_client.
const COMMAND_VERSION = 1;

export interface UseSocketOptions {
  clientType: ClientType;
  audience?: IncidentMode;
  token?: string | null;
  /** An enrolled billboard's session; its audience overrides the audience option. */
  displaySession?: DisplaySession | null;
  /** Hold off connecting, e.g. while a billboard swaps its enrollment code. */
  paused?: boolean;
  onUnauthorized?: () => void;
}

type IncidentsByMode = Record<IncidentMode, Incident | null>;

const COMMAND_TIMEOUT_MS = 5000;
// The relay re-sends crowd state every 2 s; silence longer than this means the reading can no longer be trusted.
const CROWD_SILENCE_MS = 6000;
const socketUrl = (import.meta.env.VITE_SOCKET_URL as string | undefined) || relayBase || undefined;

export function useSocket({ clientType, audience: requestedAudience = 'live', token = null, displaySession = null, paused = false, onUnauthorized }: UseSocketOptions) {
  const audience = displaySession?.audience ?? requestedAudience;
  const [isConnected, setIsConnected] = useState(false);
  const [venue, setVenue] = useState<VenueInfo | null>(null);
  const [incidents, setIncidents] = useState<IncidentsByMode>({ live: null, drill: null });
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [managedDisplays, setManagedDisplays] = useState<ManagedDisplay[]>([]);
  const [receipts, setReceipts] = useState<Record<string, ReceiptSummary>>({});
  const [crowd, setCrowd] = useState<CrowdState | null>(null);
  const crowdHeardAt = useRef(0);
  // The relay's time at the session message, and our monotonic time then. Relay time now = that plus elapsed
  // monotonic time, so neither a wrong device clock nor a clock change while running can skew commands or the all-clear.
  const relayClock = useRef<{ server: number; mono: number } | null>(null);
  const [, setTick] = useState(0);

  const socketRef = useRef<Socket | null>(null);
  const renderedRef = useRef(new Set<string>());
  // The revision this screen has on view now, reported as visible whenever the page is in view.
  const shownRef = useRef<{ incidentId: string; revision: number } | null>(null);
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    if ((clientType === 'operator' && !token) || paused) return;

    // A new audience or session starts empty: nothing from the previous one may carry over.
    setIncidents({ live: null, drill: null });
    renderedRef.current.clear();
    shownRef.current = null;
    const socket = io(socketUrl, {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 1000,
      auth:
        clientType === 'operator'
          ? { token }
          : displaySession
            ? { clientType, audience, deviceId: displaySession.deviceId, deviceSession: displaySession.session }
            : { clientType, audience, deviceId: getDeviceId(clientType) },
    });
    socketRef.current = socket;

    const reportVisible = () => {
      const shown = shownRef.current;
      if (shown && document.visibilityState === 'visible') socket.emit('incident:receipt', { ...shown, stage: 'visible' });
    };
    document.addEventListener('visibilitychange', reportVisible);

    // Displays confirm every revision they receive, including the clear.
    const acknowledge = (incident: Incident) => {
      if (clientType === 'operator') return;
      socket.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'received' });
      // After a reconnect the alert stays mounted, so repeat the rendered report it already made.
      if (renderedRef.current.has(`${incident.id}:${incident.revision}`)) {
        socket.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
        if (shownRef.current?.incidentId === incident.id && shownRef.current.revision === incident.revision) reportVisible();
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
    socket.on('disconnect', (reason) => {
      setIsConnected(false);
      // socket.io does not retry after the relay drops a socket. A screen must, so a revoked or replaced
      // enrollment surfaces as display_not_enrolled instead of a screen that silently stays offline.
      if (clientType !== 'operator' && reason === 'io server disconnect') socket.connect();
    });
    socket.on('connect_error', (err) => {
      setIsConnected(false);
      if (['unauthorized', 'wrong_venue', 'display_not_enrolled', 'wrong_audience'].includes(err.message)) {
        socket.disconnect();
        unauthorizedRef.current?.();
      }
    });

    socket.on('session-ended', () => {
      socket.disconnect();
      unauthorizedRef.current?.();
    });
    socket.on('session', (session: { venue: VenueInfo; serverTime?: number }) => {
      if (typeof session.serverTime === 'number') relayClock.current = { server: session.serverTime, mono: performance.now() };
      setTick((n) => n + 1);
      setVenue(session.venue);
    });
    socket.on('incident-snapshot', (list: Incident[]) => {
      // The snapshot is authoritative: it replaces whatever this screen held before reconnecting.
      const next: IncidentsByMode = { live: null, drill: null };
      for (const incident of list) next[incident.mode] = incident;
      setIncidents(next);
      list.forEach(acknowledge);
    });
    socket.on('incident', apply);
    socket.on('devices', (list: DeviceInfo[]) => Array.isArray(list) && setDevices(list));
    socket.on('managed-displays', (list: ManagedDisplay[]) => Array.isArray(list) && setManagedDisplays(list));
    // Summaries can arrive out of order; an older revision's never replaces a newer one.
    socket.on('incident-receipts', (summary: ReceiptSummary) =>
      setReceipts((prev) => {
        const held = prev[summary.incidentId];
        return held && held.revision > summary.revision ? prev : { ...prev, [summary.incidentId]: summary };
      }),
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
      document.removeEventListener('visibilitychange', reportVisible);
      window.clearInterval(silenceTimer);
      socket.disconnect();
      socketRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconnect only when the session itself changes
  }, [clientType, audience, token, displaySession?.session, paused]);

  const relayNow = useCallback(() => {
    const c = relayClock.current;
    return c ? c.server + (performance.now() - c.mono) : Date.now();
  }, []);

  /** Sends a command in the versioned envelope. Without an envelope it is a fresh, single attempt. */
  const sendCommand = useCallback(
    (event: CommandEvent, args: Record<string, unknown>, envelope?: CommandEnvelope): Promise<CommandResult> => {
      const socket = socketRef.current;
      if (!socket || !socket.connected) return Promise.resolve({ ok: false, error: 'not_connected' });
      const { requestId, issuedAt } = envelope || { requestId: randomId(), issuedAt: relayNow() };
      return new Promise((resolve) => {
        socket.timeout(COMMAND_TIMEOUT_MS).emit(event, { v: COMMAND_VERSION, ...args, requestId, issuedAt }, (err: Error | null, res: CommandResult) => {
          resolve(err ? { ok: false, error: 'no_acknowledgement' } : res);
        });
      });
    },
    [relayNow],
  );

  const raiseIncident = useCallback(
    (hazard: Hazard, mode: IncidentMode, source: Incident['source'] = 'manual') => sendCommand('incident:raise', { hazard, mode, source }),
    [sendCommand],
  );

  const reportRendered = useCallback((incident: Incident) => {
    renderedRef.current.add(`${incident.id}:${incident.revision}`);
    shownRef.current = { incidentId: incident.id, revision: incident.revision };
    socketRef.current?.emit('incident:receipt', { ...shownRef.current, stage: 'rendered' });
    if (document.visibilityState === 'visible') socketRef.current?.emit('incident:receipt', { ...shownRef.current, stage: 'visible' });
  }, []);

  const ownIncident = incidents[audience];
  const activeIncident = ownIncident && ownIncident.state === 'active' ? ownIncident : null;

  // The all-clear stays on screen until the relay's deadline, counted on the relay's clock, then the idle view returns.
  // Offline it is withheld: a screen that cannot hear a new alert must not keep saying it is safe.
  const cleared = ownIncident?.state === 'cleared' ? ownIncident : null;
  const allClearUntil = allClearDeadline(cleared);
  const now = relayNow();
  useEffect(() => {
    const left = allClearUntil - relayNow();
    if (left <= 0) return;
    // Timers in a background tab can fire late; the visibility check below re-evaluates on resume.
    const timer = window.setTimeout(() => setTick((n) => n + 1), left + 50);
    const resume = () => setTick((n) => n + 1);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [allClearUntil, relayNow]);
  const allClear = isConnected && relayClock.current && allClearUntil > now ? cleared : null;

  return {
    isConnected,
    venue,
    incidents,
    /** This screen's latest incident, active or cleared, so the clear can be confirmed as shown too. */
    ownIncident,
    activeIncident,
    /** The cleared incident while its all-clear should still be shown, else null. */
    allClear,
    devices,
    managedDisplays,
    receipts,
    // Without a connection the last crowd reading cannot be trusted.
    crowd: isConnected ? crowd : null,
    raiseIncident,
    sendCommand,
    relayNow,
    reportRendered,
  };
}

/** The relay's all-clear deadline (ms, relay clock), or 0. Incidents cleared before the relay sent one fall back to clearedAt + showForSeconds. */
export function allClearDeadline(incident: Incident | null | undefined): number {
  if (!incident || incident.state !== 'cleared') return 0;
  if (incident.allClearUntil) return Date.parse(incident.allClearUntil);
  const showFor = incident.message.showForSeconds;
  return incident.clearedAt && showFor ? Date.parse(incident.clearedAt) + showFor * 1000 : 0;
}
