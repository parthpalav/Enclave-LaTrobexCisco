const fs = require('fs');

const HAZARDS = ['OVERCROWDING', 'EARTHQUAKE', 'FIRE', 'GENERAL'];

function loadVenue(file) {
  const venue = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = [];
  if (!venue.id || !venue.name) problems.push('id and name are required');
  if (!(venue.capacity > 0)) problems.push('capacity must be a positive number');
  if (!venue.messages || !venue.messages.GENERAL) problems.push('messages.GENERAL is required as the fallback');
  for (const point of venue.assemblyPoints || []) {
    if (typeof point.latitude !== 'number' || typeof point.longitude !== 'number') {
      problems.push(`assembly point ${point.id || point.name} needs numeric latitude and longitude`);
    }
  }
  if (problems.length) throw new Error(`Invalid venue config ${file}: ${problems.join('; ')}`);
  venue.assemblyPoints = venue.assemblyPoints || [];
  venue.thresholds = { warning: 0.6, danger: 0.85, ...venue.thresholds };
  venue.telemetry = { staleAfterSeconds: 10, ...venue.telemetry };
  return venue;
}

/** One canonical message per incident, used by every screen and by speech. */
function buildMessage(venue, hazard) {
  const text = venue.messages[hazard] || venue.messages.GENERAL;
  return {
    ...text,
    venueName: venue.name,
    assemblyPoint: venue.assemblyPoints[0] || null,
    helpContact: venue.helpContact || null,
  };
}

/** Public subset safe to send to any display. */
function publicVenue(venue) {
  const { id, name, isExample, capacity, assemblyPoints, helpContact } = venue;
  return { id, name, isExample: Boolean(isExample), capacity, assemblyPoints, helpContact: helpContact || null };
}

module.exports = { HAZARDS, loadVenue, buildMessage, publicVenue };
