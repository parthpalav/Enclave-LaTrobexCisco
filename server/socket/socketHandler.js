const { HAZARDS, buildMessage, publicVenue } = require('../lib/venue');
const { MODES } = require('../lib/incidentStore');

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
function initSocketHandler(io, { auth, store, venue, logger, crowd }) {
  const receipts = new Map(); // incidentId -> Map(deviceId -> receipt)

  io.use((socket, next) => {
    const { token, clientType, audience, deviceId } = socket.handshake.auth || {};
    let claims = null;
    if (token) {
      claims = auth.verify(token);
      if (!claims || claims.role !== 'operator') return next(new Error('unauthorized'));
      if (claims.venueId !== venue.id) return next(new Error('wrong_venue'));
    }
    const isOperator = Boolean(claims);
    socket.data = {
      role: isOperator ? 'operator' : 'display',
      actor: isOperator ? claims.name : null,
      clientType: isOperator ? 'operator' : CLIENT_TYPES.includes(clientType) ? clientType : 'attendee',
      audience: audience === 'drill' ? 'drill' : 'live',
      deviceId: typeof deviceId === 'string' && deviceId ? deviceId.slice(0, 64) : socket.id,
      connectedAt: new Date().toISOString(),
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
      connectedAt: s.data.connectedAt,
    }));
    io.to('operators').emit('devices', list);
  }

  function receiptSummary(incidentId) {
    const byDevice = receipts.get(incidentId) || new Map();
    const summary = { incidentId, received: 0, rendered: 0, byType: {} };
    for (const r of byDevice.values()) {
      const t = (summary.byType[r.clientType] ||= { received: 0, rendered: 0 });
      if (r.receivedAt) { summary.received += 1; t.received += 1; }
      if (r.renderedAt) { summary.rendered += 1; t.rendered += 1; }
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

  io.on('connection', (socket) => {
    const { role, clientType, audience, actor } = socket.data;
    socket.join(role === 'operator' ? 'operators' : `audience:${audience}`);
    logger.info('Client connected', `${socket.id} ${role}/${clientType}${actor ? ` (${actor})` : ''} audience=${audience}`);

    socket.emit('session', { role, clientType, audience, venue: publicVenue(venue) });
    socket.emit('incident-snapshot', visibleIncidents(socket));
    if (crowd) socket.emit('crowd-state', crowd.current());
    if (role === 'operator') {
      for (const incident of visibleIncidents(socket)) socket.emit('incident-receipts', receiptSummary(incident.id));
    }
    rosterUpdate();

    socket.on('incident:raise', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      const hazard = HAZARDS.includes(data.hazard) ? data.hazard : null;
      const mode = MODES.includes(data.mode) ? data.mode : null;
      const source = SOURCES.includes(data.source) ? data.source : 'manual';
      if (!hazard || !mode) return reply(ack, { ok: false, error: 'invalid_request' });
      // Simulator events can only ever become drills, whatever the client asks for.
      if (source === 'seismos-drill' && mode !== 'drill') return reply(ack, { ok: false, error: 'simulator_must_be_drill' });

      let result;
      try {
        result = store.raise({
          hazard,
          mode,
          source,
          actor,
          message: buildMessage(venue, hazard),
          requestId: typeof data.requestId === 'string' ? data.requestId.slice(0, 80) : null,
        });
      } catch (err) {
        logger.alert('Incident not saved', err.message);
        return reply(ack, { ok: false, error: 'storage_failed' });
      }
      if (result.changed) {
        receipts.set(result.incident.id, new Map());
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident.id));
        logger.alert(`${mode === 'drill' ? 'Drill' : 'Live'} incident raised`, `${hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, { ok: true, changed: result.changed, incident: result.incident });
    });

    socket.on('incident:clear', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      let result;
      try {
        result = store.clear({ incidentId: data.incidentId, actor });
      } catch (err) {
        logger.alert('Clear not saved', err.message);
        return reply(ack, { ok: false, error: 'storage_failed' });
      }
      if (result.error) return reply(ack, { ok: false, error: result.error });
      if (result.changed) {
        broadcast(result.incident);
        logger.success('Incident cleared', `${result.incident.hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, { ok: true, changed: result.changed, incident: result.incident });
    });

    socket.on('incident:receipt', (data = {}) => {
      if (role !== 'display' || !RECEIPT_STAGES.includes(data.stage)) return;
      const incident = store.findById(data.incidentId);
      if (!incident || incident.mode !== audience) return;
      if (!receipts.has(incident.id)) receipts.set(incident.id, new Map());
      const byDevice = receipts.get(incident.id);
      const entry = byDevice.get(socket.data.deviceId) || { clientType };
      entry[data.stage === 'received' ? 'receivedAt' : 'renderedAt'] ||= new Date().toISOString();
      byDevice.set(socket.data.deviceId, entry);
      io.to('operators').emit('incident-receipts', receiptSummary(incident.id));
    });

    socket.on('disconnect', (reason) => {
      logger.warn('Client disconnected', `${socket.id} ${role}/${clientType} [${reason}]`);
      rosterUpdate();
    });
  });
}

module.exports = { initSocketHandler };
