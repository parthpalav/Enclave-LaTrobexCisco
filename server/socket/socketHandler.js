const fs = require('fs');
const path = require('path');
const { HAZARDS, buildPhaseMessages, publicVenue } = require('../lib/venue');
const { MODES, CommandError } = require('../lib/incidentStore');
const { publicCrowd } = require('../lib/crowdState');
const { drillResults } = require('../lib/results');

const CLIENT_TYPES = ['attendee', 'billboard'];
const SOURCES = ['manual', 'seismos-drill'];
// received: the page got it. rendered: the app drew it. visible: drawn while the page was in view.
// None of these is a person acknowledging it; the relay does not collect that.
const RECEIPT_STAGES = { received: 'receivedAt', rendered: 'renderedAt', visible: 'visibleAt' };
const MAX_REVISIONS_KEPT = 20;
// Raise, phase and clear must arrive as { v, requestId, issuedAt, ...args }. A client that sends another
// version (or none: dashboards from before the contract) is told to reload instead of being guessed at.
const COMMAND_VERSION = 1;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,80}$/;

function readEnvelope(data) {
  if (data.v !== COMMAND_VERSION) return { error: 'unsupported_client' };
  if (typeof data.requestId !== 'string' || !REQUEST_ID.test(data.requestId) || !Number.isFinite(data.issuedAt)) {
    return { error: 'invalid_request' };
  }
  return { requestId: data.requestId, issuedAt: data.issuedAt };
}

const reply = (ack, body) => {
  if (typeof ack === 'function') ack(body);
};

/**
 * Socket roles:
 *  - operator: authenticated with a signed token, may raise and clear incidents, sees the device roster.
 *  - display: anonymous and read-only. Joins either the live or the drill audience.
 */
/**
 * Parses MANAGED_DISPLAYS ("lobby-1,gate-2:drill") into the roster of enrolled screens.
 * ":drill" puts a screen on the drill roster; otherwise it is on the live roster.
 * Screens get their credentials by one-time enrollment from the dashboard, never from this setting.
 */
function parseManagedDisplays(value) {
  if (!value) return [];
  const ids = new Set();
  return value.split(',').map((entry) => {
    const [id, audience = 'live', ...rest] = entry.trim().split(':');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) || !['live', 'drill'].includes(audience) || rest.length) {
      throw new Error('MANAGED_DISPLAYS must look like lobby-1,gate-2:drill. Keys are no longer set here: enroll each screen from the dashboard.');
    }
    if (ids.has(id)) throw new Error(`MANAGED_DISPLAYS lists ${id} twice`);
    ids.add(id);
    return { id, audience };
  });
}

function loadReceipts(file) {
  const receipts = new Map();
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // none yet, or unreadable: start empty rather than refuse to start
  }
  for (const [id, byRev] of Object.entries(saved)) {
    receipts.set(id, new Map(Object.entries(byRev).map(([rev, byDevice]) => [Number(rev), new Map(Object.entries(byDevice))])));
  }
  return receipts;
}

function initSocketHandler(io, { auth, store, venue, logger, crowd, liveEnabled = false, registry, push = null }) {
  const managedDisplays = registry.displays;
  // incidentId -> Map(revision -> Map(deviceId -> receipt)), for current incidents only.
  // Enrolled-screen receipts are saved next to the incident state, so a restart never turns a screen that
  // drew an alert into "missing". Anonymous browser counts stay in memory: they are tallies, not a roster.
  const receiptsFile = path.join(path.dirname(store.stateFile), `receipts-${venue.id}.json`);
  const receipts = loadReceipts(receiptsFile);
  const startedAt = new Date().toISOString();
  const pushResults = new Map(); // incidentId -> Map(revision -> push result); memory only, like anonymous counts
  function saveReceipts() {
    const out = {};
    for (const [id, byRevision] of receipts) {
      for (const [rev, byDevice] of byRevision) {
        for (const [deviceId, entry] of byDevice) if (entry.managed) ((out[id] ||= {})[rev] ||= {})[deviceId] = entry;
      }
    }
    const tmp = `${receiptsFile}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(out));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, receiptsFile);
    } catch (err) {
      logger.warn('Could not save screen receipts', err.message); // the in-memory view is still right until a restart
    }
  }

  io.use((socket, next) => {
    const { token, clientType, audience, deviceId, deviceSession } = socket.handshake.auth || {};
    // A rostered screen proves its enrollment; its id can not be borrowed by a browser tab.
    let enrolled = null;
    if (registry.find(deviceId)) {
      enrolled = registry.verify(deviceId, deviceSession);
      if (!enrolled) return next(new Error('display_not_enrolled'));
      // It stays on its roster's channel, so the expected count always matches who can receive.
      if ((audience === 'drill' ? 'drill' : 'live') !== enrolled.audience) return next(new Error('wrong_audience'));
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

  /** The receipts of one revision. The current revision's bucket is opened on demand; older ones only exist if they were opened while current. */
  function revisionReceipts(incident, revision = incident.revision) {
    // Archived incidents keep their screen receipts too, so their delivery can be reconstructed later.
    const keptIds = new Set([...MODES.map((m) => store.current(m)).filter(Boolean).map((i) => i.id), ...store.archivedIds()]);
    let pruned = false;
    for (const id of receipts.keys()) if (!keptIds.has(id)) pruned = receipts.delete(id);
    for (const id of pushResults.keys()) if (!keptIds.has(id)) pushResults.delete(id);
    if (pruned) saveReceipts();
    let byRevision = receipts.get(incident.id);
    if (!byRevision) receipts.set(incident.id, (byRevision = new Map()));
    if (!byRevision.has(revision) && revision === incident.revision) {
      byRevision.set(revision, new Map());
      if (byRevision.size > MAX_REVISIONS_KEPT) byRevision.delete(byRevision.keys().next().value);
    }
    return byRevision.get(revision) || null;
  }

  function revisionResult(incident, revision, byDevice) {
    // received/rendered/visible/byType count anonymous browsers only; enrolled screens are reported under managed.
    const result = { revision, received: 0, rendered: 0, visible: 0, byType: {} };
    for (const r of byDevice.values()) {
      if (r.managed) continue;
      const t = (result.byType[r.clientType] ||= { received: 0, rendered: 0, visible: 0 });
      for (const stage of Object.keys(RECEIPT_STAGES)) {
        if (r[RECEIPT_STAGES[stage]]) { result[stage] += 1; t[stage] += 1; }
      }
    }
    // The roster was fixed when the incident was raised, so an offline screen stays in the count as missing.
    // Incidents saved before rosters were stored fall back to the live roster.
    const expected = incident.expectedDevices || (incident.mode === 'live' ? managedDisplays.map((d) => d.id) : []);
    if (expected.length) {
      const has = (field) => expected.filter((id) => byDevice.get(id)?.[field]);
      result.managed = {
        expected: expected.length,
        rendered: has('renderedAt').length,
        visible: has('visibleAt').length,
        missing: expected.filter((id) => !byDevice.get(id)?.renderedAt),
        // Not connected right now. Separate from missing: a screen can have drawn the alert and gone offline since.
        offline: expected.filter((id) => !displays().some((s) => s.data.managed && s.data.deviceId === id)),
        // Drew this revision only after a newer one had replaced it.
        late: has('late'),
      };
    }
    return result;
  }

  /** Delivery for the current revision, plus every earlier revision of this incident still held. */
  function receiptSummary(incident) {
    const current = revisionReceipts(incident);
    const byRevision = receipts.get(incident.id);
    return {
      incidentId: incident.id,
      state: incident.state,
      ...revisionResult(incident, incident.revision, current),
      revisions: [...byRevision.keys()].sort((a, b) => a - b).map((rev) => revisionResult(incident, rev, byRevision.get(rev))),
    };
  }

  /**
   * Delivery evidence for any held incident, current or archived: per revision the counts, and per expected
   * screen when it received, drew and showed each revision. Anonymous browser tallies are memory only, so
   * after a restart only enrolled screens have evidence; heldRevisions says which revisions any is held for.
   */
  function deliveryFor(incident) {
    const byRevision = receipts.get(incident.id) || new Map();
    const held = [...byRevision.keys()].sort((a, b) => a - b);
    const online = new Set(displays().filter((s) => s.data.managed).map((s) => s.data.deviceId));
    return {
      heldRevisions: held,
      maxRevisionsHeld: MAX_REVISIONS_KEPT,
      anonymousCountsSince: startedAt,
      revisions: held.map((rev) => revisionResult(incident, rev, byRevision.get(rev))),
      screens: (incident.expectedDevices || []).map((id) => {
        const stages = {};
        for (const rev of held) {
          const r = byRevision.get(rev).get(id);
          if (r) stages[rev] = { receivedAt: r.receivedAt || null, renderedAt: r.renderedAt || null, visibleAt: r.visibleAt || null, late: Boolean(r.late) };
        }
        const drawn = held.filter((rev) => stages[rev]?.renderedAt);
        return { id, online: online.has(id), lastRenderedRevision: drawn.length ? drawn[drawn.length - 1] : null, everRendered: drawn.length > 0, byRevision: stages };
      }),
    };
  }

  /** Per-step results of a held incident, from its audit steps, its receipts and the push results of this run. */
  function resultsFor(incident, events) {
    return drillResults({ incident, events, byRevision: receipts.get(incident.id) || new Map(), pushByRevision: pushResults.get(incident.id) });
  }

  function emitDisplays() {
    io.to('operators').emit('managed-displays', registry.list());
  }

  /** Drops every socket of one enrolled screen, after its session was replaced or revoked. */
  function disconnectDevice(deviceId) {
    for (const s of displays()) if (s.data.managed && s.data.deviceId === deviceId) s.disconnect(true);
  }

  function broadcast(incident) {
    io.to('operators').to(`audience:${incident.mode}`).emit('incident', incident);
    // Push runs after the sockets and never holds them up; operators see how many push services took it.
    if (push) {
      push.notify(incident).then((result) => {
        if (!pushResults.has(incident.id)) pushResults.set(incident.id, new Map());
        pushResults.get(incident.id).set(incident.revision, result);
        io.to('operators').emit('push-result', result);
        if (result.sent) logger.info('Web push', `${incident.mode} rev ${incident.revision}: ${result.accepted}/${result.sent} accepted, ${result.gone} expired, ${result.failed} failed`);
      });
    }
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
      const { incident, changed, replayed, superseded } = fn();
      return { ok: true, changed, incident, ...(replayed ? { replayed: true } : {}), ...(superseded ? { superseded: true } : {}) };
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

    // serverTime lets a dashboard stamp issuedAt on the relay's clock, whatever its own clock says.
    socket.emit('session', { role, clientType, audience, venue: publicVenue(venue, { liveEnabled }), serverTime: Date.now(), commandVersion: COMMAND_VERSION });
    socket.emit('incident-snapshot', visibleIncidents(socket));
    if (crowd) socket.emit('crowd-state', role === 'display' && audience === 'live' ? publicCrowd(crowd.current()) : crowd.current());
    if (role === 'operator') {
      for (const incident of visibleIncidents(socket)) socket.emit('incident-receipts', receiptSummary(incident));
      socket.emit('managed-displays', registry.list());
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

    // Whoever may raise a live alert is who may move it on or end it: a person, never the shared drill password,
    // whatever LIVE_ALERTS says now. A live incident saved earlier keeps that rule after a config change.
    const liveNeedsName = (incidentId) => socket.data.shared && store.findById(incidentId)?.mode === 'live';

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

      const envelope = readEnvelope(data);
      if (envelope.error) return reply(ack, { ok: false, error: envelope.error });
      const { requestId, issuedAt } = envelope;
      const replaces = typeof data.replaces === 'string' ? data.replaces : null;
      const result = run('raise', () =>
        store.raise({
          hazard,
          mode,
          source,
          actor,
          phaseMessages: buildPhaseMessages(venue, hazard),
          expectedDevices: managedDisplays.filter((d) => d.audience === mode).map((d) => d.id),
          requestId,
          issuedAt,
          replaces,
        }),
      );
      if (!result.ok) return reply(ack, result);
      if (result.changed && !result.replayed) { // a replay answers only the requester
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.alert(`${mode === 'drill' ? 'Drill' : 'Live'} incident raised`, `${hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, result);
    });

    socket.on('incident:clear', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      if (!sessionValid()) return reply(ack, { ok: false, error: 'session_expired' });
      const envelope = readEnvelope(data);
      if (envelope.error) return reply(ack, { ok: false, error: envelope.error });
      if (liveNeedsName(data.incidentId)) return reply(ack, { ok: false, error: 'named_account_required' });
      const result = run('clear', () => store.clear({ incidentId: data.incidentId, actor, ...envelope }));
      if (!result.ok) return reply(ack, result);
      if (result.changed && !result.replayed) { // a replay answers only the requester
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.success('Incident cleared', `${result.incident.hazard} by ${actor} (rev ${result.incident.revision})`);
      }
      reply(ack, result);
    });

    socket.on('incident:phase', (data = {}, ack) => {
      if (role !== 'operator') return reply(ack, { ok: false, error: 'forbidden' });
      if (!sessionValid()) return reply(ack, { ok: false, error: 'session_expired' });
      const envelope = readEnvelope(data);
      if (envelope.error) return reply(ack, { ok: false, error: envelope.error });
      if (liveNeedsName(data.incidentId)) return reply(ack, { ok: false, error: 'named_account_required' });
      const result = run('phase', () => store.setPhase({ incidentId: data.incidentId, phase: data.phase, actor, ...envelope }));
      if (!result.ok) return reply(ack, result);
      if (result.changed && !result.replayed) { // a replay answers only the requester
        broadcast(result.incident);
        io.to('operators').emit('incident-receipts', receiptSummary(result.incident));
        logger.alert('Incident phase changed', `${result.incident.hazard} -> ${result.incident.phase} by ${actor}`);
      }
      reply(ack, result);
    });

    socket.on('incident:receipt', (data = {}) => {
      const field = RECEIPT_STAGES[data.stage];
      if (role !== 'display' || !field || !Number.isInteger(data.revision)) return;
      const incident = store.findById(data.incidentId);
      // Receipts count per revision, so a phase change and the clear each need their own.
      if (!incident || incident.mode !== audience || data.revision > incident.revision) return;
      const byDevice = revisionReceipts(incident, data.revision);
      if (!byDevice) return; // a revision this relay never held open
      const entry = byDevice.get(socket.data.deviceId) || { clientType, managed: socket.data.managed };
      const fresh = !entry[field];
      if (fresh) {
        entry[field] = new Date().toISOString();
        if (field === 'renderedAt' && data.revision < incident.revision) entry.late = true;
      }
      byDevice.set(socket.data.deviceId, entry);
      if (entry.managed && fresh) saveReceipts();
      io.to('operators').emit('incident-receipts', receiptSummary(incident));
    });

    socket.on('disconnect', (reason) => {
      logger.warn('Client disconnected', `${socket.id} ${role}/${clientType} [${reason}]`);
      rosterUpdate();
    });
  });

  return { emitCrowd, emitDisplays, disconnectDevice, deliveryFor, resultsFor };
}

module.exports = { initSocketHandler, parseManagedDisplays };
