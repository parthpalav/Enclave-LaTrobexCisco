const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: connect } = require('socket.io-client');

const { createRelay } = require('../app');
const { createAuth } = require('../lib/auth');
const { loadVenue } = require('../lib/venue');
const { IncidentStore } = require('../lib/incidentStore');

const silent = { info() {}, warn() {}, success() {}, alert() {}, metrics() {} };
const venue = { ...loadVenue(path.join(__dirname, '..', 'config', 'venue.json')), isExample: false };
const auth = createAuth({ secret: 'test-secret', operatorPassword: 'pw', accounts: [{ name: 'Tester', password: 'pw' }], telemetryKey: 'tk' });

async function startRelay({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-')), crowd = null, venueOverride, liveEnabled = true, authOverride = null, managedDisplays = [] } = {}) {
  const v = venueOverride || venue;
  const store = new IncidentStore({ dir, venueId: v.id });
  const relayAuth = authOverride || auth;
  const relay = createRelay({ venue: v, auth: relayAuth, store, crowd, logger: silent, liveEnabled, managedDisplays });
  await new Promise((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${relay.server.address().port}`;
  const sockets = [];

  const client = (authData = {}) =>
    new Promise((resolve, reject) => {
      const s = connect(url, { auth: authData, transports: ['websocket'], forceNew: true, reconnection: false });
      sockets.push(s);
      s.inbox = [];
      s.onAny((event, payload) => s.inbox.push({ event, payload }));
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });

  const operator = () => client({ token: auth.login('pw', 'Tester', v.id) });

  const close = async () => {
    sockets.forEach((s) => s.disconnect());
    relay.io.close();
    await new Promise((resolve) => relay.server.close(resolve));
  };

  return { url, dir, store, relay, client, operator, close };
}

// Commands with a request id carry the time the client first issued them, as the dashboard does.
const emitAck = (socket, event, data) =>
  new Promise((resolve) => socket.emit(event, data?.requestId && !('issuedAt' in data) ? { issuedAt: Date.now(), ...data } : data, resolve));

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const received = (socket, event) => socket.inbox.filter((m) => m.event === event).map((m) => m.payload);

module.exports = { startRelay, emitAck, waitFor, received, auth, venue };
