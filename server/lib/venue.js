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
  // A route names its destination by id, so reordering the list can never change where people are sent.
  for (const [where, m] of routedMessages(messages)) {
    if (m.assemblyPointId != null && !(venue.assemblyPoints || []).some((p) => p.id === m.assemblyPointId)) {
      problems.push(`${where}.assemblyPointId ${m.assemblyPointId} is not an assembly point id`);
    }
  }
  const fingerprint = (venue.telemetry || {}).sourceFingerprint;
  if (fingerprint != null && !/^[0-9a-f]{16}$/.test(fingerprint)) {
    problems.push('telemetry.sourceFingerprint must be the 16-character source_fingerprint CrowdVision lists for the approved camera');
  }
  const coverage = (venue.telemetry || {}).coverage;
  if (coverage && (!['venue', 'zone'].includes(coverage.scope) || (coverage.capacity != null && !(coverage.capacity > 0)))) {
    problems.push('telemetry.coverage needs scope "venue" or "zone" and, if given, a positive capacity');
  }
  if (coverage && coverage.partial != null && typeof coverage.partial !== 'boolean') problems.push('telemetry.coverage.partial must be true or false');
  if (problems.length) throw new Error(`Invalid venue config ${file}: ${problems.join('; ')}`);
  venue.assemblyPoints = venue.assemblyPoints || [];
  venue.thresholds = { warning: 0.6, danger: 0.85, ...venue.thresholds };
  venue.telemetry = { staleAfterSeconds: 10, ...venue.telemetry };
  venue.allClearSeconds = venue.allClearSeconds || 300;
  return venue;
}

/** Every message that is shown in an evacuate phase, with its config path: the hazards, and EARTHQUAKE.evacuate. */
function routedMessages(messages) {
  return HAZARDS.flatMap((h) => {
    const m = messages[h];
    if (!m) return [];
    return m.evacuate ? [[`messages.${h}.evacuate`, m.evacuate]] : [[`messages.${h}`, m]];
  });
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
  // Live routes are approved one by one: each evacuate phase names its assembly point, or null for "follow staff".
  for (const [where, m] of routedMessages(venue.messages)) {
    if (!('assemblyPointId' in m)) problems.push(`${where} needs assemblyPointId (an approved assembly point id, or null for no route)`);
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
  const common = { venueName: venue.name, venueRevision: venue.revision, helpContact: venue.helpContact || null };
  const noRoute = { assemblyPoint: null, accessibleAlternative: null };
  const allClear = { ...strip(venue.messages.ALL_CLEAR), ...common, ...noRoute, showForSeconds: venue.allClearSeconds };
  if (!evacuate) return { evacuate: { ...strip(text), ...common, ...route(venue, text) }, allClear };
  // Shelter means stay put: no destination is shown or spoken in that phase.
  return { shelter: { ...strip(text), ...common, ...noRoute }, evacuate: { ...strip(text), ...strip(evacuate), ...common, ...route(venue, evacuate) }, allClear };
}

const strip = ({ assemblyPointId: _id, evacuate: _e, ...rest } = {}) => rest;

/**
 * The destination for one evacuate phase: the approved assemblyPointId, null when the venue chose "no route",
 * or (drills on an unapproved venue only, since live needs ids) the first step-free point.
 * A destination that is not step-free always carries the first step-free one as the alternative.
 */
function route(venue, message) {
  const points = venue.assemblyPoints;
  let point;
  if ('assemblyPointId' in message) point = message.assemblyPointId === null ? null : points.find((p) => p.id === message.assemblyPointId);
  else point = points.find((p) => p.accessible) || points[0] || null;
  const stepFree = points.find((p) => p.accessible) || null;
  return { assemblyPoint: point || null, accessibleAlternative: point && !point.accessible && stepFree ? stepFree : null };
}

/** Public subset safe to send to any display. */
function publicVenue(venue, { liveEnabled = false } = {}) {
  const { id, name, isExample, capacity, assemblyPoints, helpContact } = venue;
  return { id, name, isExample: Boolean(isExample), liveEnabled, capacity, assemblyPoints, helpContact: helpContact || null };
}

module.exports = { HAZARDS, loadVenue, liveReadiness, buildPhaseMessages, publicVenue };
