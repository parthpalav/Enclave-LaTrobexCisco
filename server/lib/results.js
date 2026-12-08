/**
 * How each step of an incident (raise, each phase change, the clear) reached people: per step, when it was
 * sent, how fast enrolled screens and open browsers showed it, which enrolled screens never did, and what the
 * push services accepted. All times are on the relay clock: the step's audit time and each receipt's arrival.
 *
 * events: the incident's audit entries; byRevision: Map(revision -> Map(deviceId -> receipt));
 * pushByRevision: Map(revision -> push result). Anonymous browsers and push results are memory only.
 */
function drillResults({ incident, events, byRevision, pushByRevision = new Map() }) {
  const expected = incident.expectedDevices || [];
  const steps = events.filter((e) => ['raise', 'phase', 'clear'].includes(e.action) && Number.isInteger(e.revision));
  return steps.map((e) => {
    const sentAt = Date.parse(e.at);
    const byDevice = byRevision.get(e.revision) || null;
    const after = (iso) => (iso ? Math.max(0, Date.parse(iso) - sentAt) : null);
    const entries = byDevice ? [...byDevice.entries()] : [];

    const rendered = expected.map((id) => after(byDevice?.get(id)?.renderedAt)).filter((ms) => ms !== null);
    const screens = expected.length
      ? {
          expected: expected.length,
          showed: rendered.length,
          missing: expected.filter((id) => !byDevice?.get(id)?.renderedAt),
          firstMs: rendered.length ? Math.min(...rendered) : null,
          // Only meaningful once every expected screen has drawn it.
          allMs: rendered.length === expected.length ? Math.max(...rendered) : null,
        }
      : null;

    const anon = entries.filter(([, r]) => !r.managed).map(([, r]) => r);
    const shown = anon.map((r) => after(r.renderedAt)).filter((ms) => ms !== null).sort((a, b) => a - b);
    const browsers = {
      received: anon.filter((r) => r.receivedAt).length,
      showed: shown.length,
      inView: anon.filter((r) => r.visibleAt).length,
      medianMs: shown.length ? shown[Math.floor((shown.length - 1) / 2)] : null,
      slowestMs: shown.length ? shown[shown.length - 1] : null,
    };

    const p = pushByRevision.get(e.revision);
    return {
      revision: e.revision,
      step: e.action === 'phase' ? `phase:${e.phase}` : e.action,
      sentAt: e.at,
      actor: e.actor || null,
      held: Boolean(byDevice), // false: this relay kept no receipts for the step (too old, or before a restart)
      screens,
      browsers,
      push: p ? { sent: p.sent, accepted: p.accepted, expired: p.gone, failed: p.failed } : null,
    };
  });
}

module.exports = { drillResults };
