const { HAZARDS, buildMessage, publicVenue } = require('../lib/venue');
const { MODES, CommandError } = require('../lib/incidentStore');
const { publicCrowd } = require('../lib/crowdState');

const CLIENT_TYPES = ['attendee', 'billboard'];
const SOURCES = ['manual', 'seismos-drill'];
const RECEIPT_STAGES = ['received', 'rendered'];

const reply = (ack, body) => {
  if (typeof ack === 'function') ack(body);
};

/**
 * Socket roles:
 *  - operator: authenticated with a signed token, may raise and clear incidents, sees the device roster.
 *  - display: anonymous and read-only. Joins either the live or the drill audience.
 */
/** Parses MANAGED_DISPLAYS ("lobby-1:key,gate-2:key") into enrolled screens. */
function parseManagedDisplays(value) {
  if (!value) return [];
  return value.split(',').map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1) throw new Error('MANAGED_DISPLAYS must look like id:key,id:key');
    return { id: pair.slice(0, i).trim(), key: pair.slice(i + 1) };
  });
}

function initSocketHandler(io, { auth, store, venue, logger, crowd, liveEnabled = false, managedDisplays = [] }) {
  // incidentId -> { revision, byDevice: Map(deviceId -> receipt) }. Only current incidents are kept.
  // shortcut: receipts live in memory; screens re-acknowledge on reconnect, so counts rebuild after a restart.
  const receipts = new Map();

  io.use((socket, next) => {
    const { token, clientType, audience, deviceId, deviceKey } = socket.handshake.auth || {};
    // An enrolled screen proves who it is; its id can not be borrowed by a browser tab.
    const enrolled = managedDisplays.find((d) => d.id === deviceId);
    if (enrolled && !(typeof deviceKey === 'string' && auth.safeEqual(deviceKey, enrolled.key))) {
      return next(new Error('unauthorized'));
    }
    let claims = null;
    if (token) {
      claims = auth.verify(token);
      if (!claims || claims.role !== 'operator') return next(new Error('unauthorized'));
      if (claims.venueId !== venue.id) return next(new Error('wrong_venue'));
    }
    const isOperator = Boolean(claims);
    socket.data = {
      token: isOperator ? token : null,
      jti: isOperator ? claims.jti : null,
      exp: isOperator ? claims.exp : null,
      shared: isOperator ? Boolean(claims.shared) : null,
      role: isOperator ? 'operator' : 'display',
      actor: isOperator ? claims.name : null,
      clientType: isOperator ? 'operator' : CLIENT_TYPES.includes(clientType) ? clientType : 'attendee',
      audience: audience === 'drill' ? 'drill' : 'live',
      deviceId: typeof deviceId === 'string' && deviceId ? deviceId.slice(0, 64) : socket.id,
      connectedAt: new Date().toISOString(),
      managed: Boolean(enrolled),
    };
    next();
  });

  const displays = () => [...io.sockets.sockets.values()].filter((s) => s.data.role === 'display');

  function rosterUpdate() {
    const list = displays().map((s) => ({
      id: s.id,
      deviceId: s.data.deviceId,
      clientType: s.data.clientType,
      audience: s.data.audience,
      managed: s.data.managed,
      connectedAt: s.data.connectedAt,
    }));
    io.to('operators').emit('devices', list);
  }

  function receiptsFor(incident) {
    let entry = receipts.get(incident.id);
    if (!entry || entry.revision !== incident.revision) {
      entry = { revision: incident.revision, byDevice: new Map() };
      receipts.set(incident.id, entry);
    }
    const currentIds = new Set(MODES.map((m) => store.current(m)).filter(Boolean).map((i) => i.id));
    for (const id of receipts.keys()) if (!currentIds.has(id)) receipts.delete(id);
    return entry;
  }

  function receiptSummary(incident) {
    const { revision, byDevice } = receiptsFor(incident);
    const summary = { incidentId: incident.id, revision, state: incident.state, received: 0, rendered: 0, byType: {} };
    for (const r of byDevice.values()) {
      const t = (summary.byType[r.clientType] ||= { received: 0, rendered: 0 });
      if (r.receivedAt) { summary.received += 1; t.received += 1; }
      if (r.renderedAt) { summary.rendered += 1; t.rendered += 1; }
    }
    // Enrolled screens are a known denominator: live alerts expect all of them, drills those in the drill audience.
    const expected = incident.mode === 'live'
      ? managedDisplays.map((d) => d.id)
      : displays().filter((s) => s.data.managed && s.data.audience === 'drill').map((s) => s.data.deviceId);
    if (expected.length) {
      const shown = expected.filter((id) => byDevice.get(id)?.renderedAt);
      summary.managed = { expected: expected.length, rendered: shown.length, missing: expected.filter((id) => !shown.includes(id)) };
    }
    return summary;
  }

  function broadcast(incident) {
    io.to('operators').to(`audience:${incident.mode}`).emit('incident', incident);
  }

  function visibleIncidents(socket) {
    const snap = store.snapshot();
    const modes = socket.data.role === 'operator' ? MODES : [socket.data.audience];
    return modes.map((m) => snap[m]).filter(Boolean);
  }

  /** Operators and drill screens see every reading; the public live channel sees only live camera data. */
  function emitCrowd() {
    if (!crowd) return;
    const state = crowd.current();
    io.to('operators').to('audience:drill').emit('crowd-state', state);
    io.to('audience:live').emit('crowd-state', publicCrowd(state));
  }

  /** Runs a store command and turns its outcome into an acknowledgement. Nothing is broadcast unless it committed. */
  function run(action, fn) {
    try {
      const { incident, changed, superseded } = fn();
      return { ok: true, changed, incident, ...(superseded ? { superseded: true } : {}) };
    } catch (err) {
      if (err instanceof CommandError) return { ok: false, error: err.code, ...(err.incident ? { incident: err.incident } : {}) };
      logger.alert(`Incident ${action} not saved`, err.message);
      return { ok: false, error: 'storage_failed' };
    }
  }

  io.on('connection', (socket) => {
    const { role, clientType, audience, actor } = socket.data;
    socket.join(role === 'operator' ? 'operators' : `audience:${audience}`);
    logger.info('Client connected', `${socket.id} ${role}/${clientType}${actor ? ` (${actor})` : ''} audience=${audience}`);

    socket.emit('session', { role, clientType, audience, venue: publicVenue(venue, { liveEnabled }) });
    socket.emit('incident-snapshot', visibleIncidents(socket));
    if (crowd) socket.emit('crowd-state', role === 'display' && audience === 'live' ? publicCrowd(crowd.current()) : crowd.current());
    if (role === 'operator') {
      for (const incident of visibleIncidents(socket)) socket.emit('incident-receipts', receiptSummary(incident));
    }
    rosterUpdate();

    // The token is checked again on every command, so an expired or signed-out session cannot keep acting.
    const endSession = () => {
      socket.emit('session-ended', { reason: 'expired_or_revoked' });
      setImmediate(() => socket.disconnect(true));
    };
    const sessionValid = () => {
      if (auth.verify(socket.data.token)) return true;
      endSession();
      return false;
    };
    // An idle operator socket leaves the operator room when its session expires, not at its next command.
    if (role === 'operator') {
      const expiry = setTimeout(endSession, Math.max(0, socket.data.exp - Date.now()));
      expiry.unref?.();
      socket.on('disconnect', () => clearTimeout(expiry));
    }

    socket.on('incident:raise', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      if (!sessionValid()) return reply(ack, { ok: false, error: 'session_expired' });
      const hazard = HAZARDS.includes(data.hazard) ? data.hazard : null;
      const mode = MODES.includes(data.mode) ? data.mode : null;
      const source = SOURCES.includes(data.source) ? data.source : 'manual';
      if (!hazard || !mode) return reply(ack, { ok: false, error: 'invalid_request' });
      // Simulator events can only ever become drills, whatever the client asks for.
      if (source === 'seismos-drill' && mode !== 'drill') return reply(ack, { ok: false, error: 'simulator_must_be_drill' });
      // Live alerts need LIVE_ALERTS=enabled and a venue that passed liveReadiness at startup.
      if (mode === 'live' && !liveEnabled) return reply(ack, { ok: false, error: 'live_disabled' });
      // A live alert must be traceable to a person, so the shared password can only run drills.
      if (mode === 'live' && socket.data.shared) return reply(ack, { ok: false, error: 'named_account_required' });

      const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 80) : null;
      const replaces = typeof data.replaces === 'string' ? data.replaces : null;
      const result = run('raise', () =>
        store.raise({ hazard, mode, source, actor, message: buildMessage(venue, hazard), requestId, issuedAt: data.issuedAt, replaces }),
      );
      if (!result.ok) return reply(ack, result);
      if (result.changed) {
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.alert(`${mode === 'drill' ? 'Drill' : 'Live'} incident raised`, `${hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, result);
    });

    socket.on('incident:clear', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      if (!sessionValid()) return reply(ack, { ok: false, error: 'session_expired' });
      const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 80) : null;
      const result = run('clear', () => store.clear({ incidentId: data.incidentId, actor, requestId, issuedAt: data.issuedAt }));
      if (!result.ok) return reply(ack, result);
      if (result.changed) {
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.success('Incident cleared', `${result.incident.hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, result);
    });

    socket.on('incident:phase', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      if (!sessionValid()) return reply(ack, { ok: false, error: 'session_expired' });
      const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 80) : null;
      const result = run('phase', () =>
        store.setPhase({ incidentId: data.incidentId, phase: data.phase, actor, requestId, issuedAt: data.issuedAt }),
      );
      if (!result.ok) return reply(ack, result);
      if (result.changed) {
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.alert('Incident phase changed', `${result.incident.hazard} -> ${result.incident.phase} by ${actor}`);
      }
      reply(ack, result);
    });

    socket.on('incident:receipt', (data = {}) => {
      if (role !== 'display' || !RECEIPT_STAGES.includes(data.stage)) return;
      const incident = store.findById(data.incidentId);
      // Receipts count per revision, so the clear needs its own acknowledgement.
      if (!incident || incident.mode !== audience || incident.revision !== data.revision) return;
      const { byDevice } = receiptsFor(incident);
      const entry = byDevice.get(socket.data.deviceId) || { clientType };
      entry[data.stage === 'received' ? 'receivedAt' : 'renderedAt'] ||= new Date().toISOString();
      byDevice.set(socket.data.deviceId, entry);
      io.to('operators').emit('incident-receipts', receiptSummary(incident));
    });

    socket.on('disconnect', (reason) => {
      logger.warn('Client disconnected', `${socket.id} ${role}/${clientType} [${reason}]`);
      rosterUpdate();
    });
  });

  return { emitCrowd };
}

module.exports = { initSocketHandler, parseManagedDisplays };
