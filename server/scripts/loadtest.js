#!/usr/bin/env node
// Fan-out load test: one relay on this machine, N drill screens on loopback, R raise/clear rounds.
// Measures, per round: operator ack time, time until each screen gets the revision, and time
// until the operator sees every screen's "rendered" receipt. Loopback only, so it shows the
// relay's own cost, not Wi-Fi or mobile networks; those must be measured at the venue.
// Usage: node scripts/loadtest.js [--displays 500] [--rounds 5]
const { startRelay, emitAck, waitFor } = require('../test/helpers');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const DISPLAYS = arg('displays', 500);
const ROUNDS = arg('rounds', 5);

const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const fmt = (values) => `p50 ${pct(values, 50).toFixed(1)} ms, p95 ${pct(values, 95).toFixed(1)} ms, max ${Math.max(...values).toFixed(1)} ms`;

async function main() {
  const relay = await startRelay({ liveEnabled: false });
  const delivery = [];
  const acks = [];
  const allRendered = [];
  let t0 = 0;

  const screens = [];
  for (let i = 0; i < DISPLAYS; i += 50) {
    const batch = [];
    for (let j = i; j < Math.min(i + 50, DISPLAYS); j++) {
      batch.push(relay.client({ clientType: 'attendee', audience: 'drill', deviceId: `load-${j}` }));
    }
    screens.push(...(await Promise.all(batch)));
  }
  for (const s of screens) {
    s.on('incident', (incident) => {
      delivery.push(performance.now() - t0);
      for (const stage of ['received', 'rendered']) {
        s.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage });
      }
    });
  }

  const op = await relay.operator();
  let latest = null;
  op.on('incident-receipts', (summary) => {
    latest = summary;
  });
  const timed = async (event, data) => {
    latest = null;
    t0 = performance.now();
    const res = await emitAck(op, event, data);
    acks.push(performance.now() - t0);
    if (!res.ok) throw new Error(`${event} failed: ${res.error}`);
    await waitFor(() => latest && latest.revision === res.incident.revision && latest.rendered >= DISPLAYS, 30000);
    allRendered.push(performance.now() - t0);
    return res.incident;
  };

  for (let r = 0; r < ROUNDS; r++) {
    const incident = await timed('incident:raise', { hazard: 'FIRE', mode: 'drill', source: 'load test', requestId: `load-raise-${r}` });
    await timed('incident:clear', { incidentId: incident.id, requestId: `load-clear-${r}` });
  }

  console.log(`Relay load test: ${DISPLAYS} drill screens, ${ROUNDS} raise + clear rounds (${acks.length} revisions), loopback`);
  console.log(`  operator ack            ${fmt(acks)}`);
  console.log(`  screen receives it      ${fmt(delivery)}  (${delivery.length} deliveries)`);
  console.log(`  every screen rendered   ${fmt(allRendered)}`);
  await relay.close();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
