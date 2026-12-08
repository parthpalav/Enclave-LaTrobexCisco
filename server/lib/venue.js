const fs = require('fs');
const crypto = require('crypto');

const HAZARDS = ['OVERCROWDING', 'EARTHQUAKE', 'FIRE', 'GENERAL'];

function loadVenue(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const venue = JSON.parse(raw);
  // Every incident records which version of the venue file its wording and routes came from.
  venue.revision = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  const problems = [];
  if (!venue.id || !venue.name) problems.push('id and name are required');
  if (!(venue.capacity > 0)) problems.push('capacity must be a positive number');
  const messages = venue.messages || {};
  if (!messages.GENERAL) problems.push('messages.GENERAL is required as the fallback');
  // Earthquakes start with "drop, cover, hold on"; the words for moving people out must be approved up front.
  if (!hasText(messages.EARTHQUAKE?.evacuate, ['headline', 'body', 'speech'])) {
    problems.push('messages.EARTHQUAKE.evacuate needs headline, body and speech (what to do once the shaking stops)');
  }
  if (!hasText(messages.ALL_CLEAR, ['title', 'headline', 'body', 'speech'])) problems.push('messages.ALL_CLEAR needs title, headline, body and speech');
  if (venue.allClearSeconds != null && !(venue.allClearSeconds > 0)) problems.push('allClearSeconds must be a positive number');
  for (const point of venue.assemblyPoints || []) {
    if (typeof point.latitude !== 'number' || typeof point.longitude !== 'number') {
      problems.push(`assembly point ${point.id || point.name} needs numeric latitude and longitude`);
    }
  }
  const coverage = (venue.telemetry || {}).coverage;
  if (coverage && (!['venue', 'zone'].includes(coverage.scope) || (coverage.capacity != null && !(coverage.capacity > 0)))) {
    problems.push('telemetry.coverage needs scope "venue" or "zone" and, if given, a positive capacity');
  }
  if (problems.length) throw new Error(`Invalid venue config ${file}: ${problems.join('; ')}`);
  venue.assemblyPoints = venue.assemblyPoints || [];
  venue.thresholds = { warning: 0.6, danger: 0.85, ...venue.thresholds };
  venue.telemetry = { staleAfterSeconds: 10, ...venue.telemetry };
  venue.allClearSeconds = venue.allClearSeconds || 300;
  return venue;
}

const hasText = (m, keys) => Boolean(m) && keys.every((k) => typeof m[k] === 'string' && m[k].trim());

/**
 * Reasons this venue may not issue live alerts. Live alerts need a real,
 * approved venue: not the packaged example, with a callable help contact, an
 * assembly point and complete wording for every hazard.
 */
function liveReadiness(venue) {
  const problems = [];
  if (venue.isExample) problems.push('the venue is marked isExample');
  const contact = venue.helpContact;
  if (!contact || !contact.label || !/^\+?[0-9][0-9 -]{2,19}$/.test(String(contact.phone || ''))) {
    problems.push('helpContact needs a label and a dialable phone number');
  }
  if (!venue.assemblyPoints.length) problems.push('at least one assembly point is required');
  const ids = new Set();
  for (const p of venue.assemblyPoints) {
    const label = p.id || p.name || '(unnamed)';
    if (!p.id || !p.name) problems.push(`assembly point ${label} needs an id and a name`);
    if (ids.has(p.id)) problems.push(`assembly point id ${p.id} is used twice`);
    ids.add(p.id);
    if (!(Math.abs(p.latitude) <= 90) || !(Math.abs(p.longitude) <= 180)) problems.push(`assembly point ${label} has coordinates out of range`);
    if (typeof p.accessible !== 'boolean') problems.push(`assembly point ${label} must say whether it is step-free (accessible: true/false)`);
  }
  if (venue.assemblyPoints.length && !venue.assemblyPoints.some((p) => p.accessible)) {
    problems.push('at least one assembly point must be step-free');
  }
  for (const hazard of HAZARDS) {
    const m = venue.messages[hazard];
    if (!m || !m.title || !m.headline || !m.body || !m.speech) problems.push(`messages.${hazard} needs title, headline, body and speech`);
  }
  return problems;
}

/**
 * The wording for every phase of one incident, frozen at raise. The relay swaps
 * incident.message to the matching entry on each phase change and on clear, so
 * phones, billboards and speech always read the same server-chosen text.
 * A hazard with shelter wording starts in shelter; the rest start in evacuate.
 */
function buildPhaseMessages(venue, hazard) {
  const { evacuate, ...text } = venue.messages[hazard] || venue.messages.GENERAL;
  const common = {
    venueName: venue.name,
    venueRevision: venue.revision,
    assemblyPoint: venue.assemblyPoints[0] || null,
    helpContact: venue.helpContact || null,
  };
  const allClear = { ...venue.messages.ALL_CLEAR, ...common, showForSeconds: venue.allClearSeconds };
  if (!evacuate) return { evacuate: { ...text, ...common }, allClear };
  return { shelter: { ...text, ...common }, evacuate: { ...text, ...evacuate, ...common }, allClear };
}

/** Public subset safe to send to any display. */
function publicVenue(venue, { liveEnabled = false } = {}) {
  const { id, name, isExample, capacity, assemblyPoints, helpContact } = venue;
  return { id, name, isExample: Boolean(isExample), liveEnabled, capacity, assemblyPoints, helpContact: helpContact || null };
}

module.exports = { HAZARDS, loadVenue, liveReadiness, buildPhaseMessages, publicVenue };
