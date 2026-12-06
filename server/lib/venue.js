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
  if (!venue.messages || !venue.messages.GENERAL) problems.push('messages.GENERAL is required as the fallback');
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
  return venue;
}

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

/** One canonical message per incident, used by every screen and by speech. */
function buildMessage(venue, hazard) {
  const text = venue.messages[hazard] || venue.messages.GENERAL;
  return {
    ...text,
    venueName: venue.name,
    venueRevision: venue.revision,
    assemblyPoint: venue.assemblyPoints[0] || null,
    helpContact: venue.helpContact || null,
  };
}

/** Public subset safe to send to any display. */
function publicVenue(venue, { liveEnabled = false } = {}) {
  const { id, name, isExample, capacity, assemblyPoints, helpContact } = venue;
  return { id, name, isExample: Boolean(isExample), liveEnabled, capacity, assemblyPoints, helpContact: helpContact || null };
}

module.exports = { HAZARDS, loadVenue, liveReadiness, buildMessage, publicVenue };
