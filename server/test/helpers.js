const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: connect } = require('socket.io-client');

const { createRelay } = require('../app');
const { createAuth } = require('../lib/auth');
const { loadVenue } = require('../lib/venue');
const { IncidentStore } = require('../lib/incidentStore');
const { DisplayRegistry } = require('../lib/displayRegistry');
const { createPush } = require('../lib/push');

const vapid = require('web-push').generateVAPIDKeys();

const silent = { info() {}, warn() {}, success() {}, alert() {}, metrics() {} };
const venue = { ...loadVenue(path.join(__dirname, '..', 'config', 'venue.json')), isExample: false };
const auth = createAuth({ secret: 'test-secret', operatorPassword: 'pw', accounts: [{ name: 'Tester', password: 'pw' }], telemetryKey: 'tk' });

async function startRelay({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-')), crowd = null, venueOverride, liveEnabled = true, authOverride = null, managedDisplays = [], pushSend = null } = {}) {
  const v = venueOverride || venue;
  const store = new IncidentStore({ dir, venueId: v.id });
  const relayAuth = authOverride || auth;
  const registry = new DisplayRegistry({ file: path.join(dir, `displays-${v.id}.json`), displays: managedDisplays });
  // pushSend stands in for the browser push services; without it web push is off, as with no VAPID keys.
  const push = pushSend && createPush({ file: path.join(dir, `push-subscriptions-${v.id}.json`), ...vapid, subject: 'mailto:ops@example.test', logger: silent, send: pushSend });
  const relay = createRelay({ venue: v, auth: relayAuth, store, crowd, logger: silent, liveEnabled, registry, push });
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

  // Enrolls a rostered screen the way the dashboard and billboard do, and returns its socket auth.
  const enrollDisplay = async (deviceId) => {
    const token = auth.login('pw', 'Tester', v.id);
    const post = (route, body, headers = {}) =>
      fetch(`${url}/relay${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const { code } = await (await post(`/displays/${deviceId}/enrollment`, {}, { Authorization: `Bearer ${token}` })).json();
    const enrolled = await (await post('/displays/enroll', { code })).json();
    return { clientType: 'billboard', audience: enrolled.audience, deviceId, deviceSession: enrolled.session };
  };

  return { url, dir, store, registry, relay, push, client, operator, enrollDisplay, close };
}

const COMMANDS = ['incident:raise', 'incident:clear', 'incident:phase'];
// Commands go out in the versioned envelope the dashboard uses: v, a request id and the time first issued.
const emitAck = (socket, event, data = {}) =>
  new Promise((resolve) =>
    socket.emit(event, COMMANDS.includes(event) ? { v: 1, requestId: require('crypto').randomUUID(), issuedAt: Date.now(), ...data } : data, resolve),
  );
// Sends exactly what it is given, for tests of malformed or old-client commands.
const emitRaw = (socket, event, data) => new Promise((resolve) => socket.emit(event, data, resolve));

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

module.exports = { startRelay, emitAck, emitRaw, waitFor, received, auth, venue };
