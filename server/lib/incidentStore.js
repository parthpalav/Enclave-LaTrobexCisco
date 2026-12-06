const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODES = ['live', 'drill'];
const MAX_REMEMBERED_REQUESTS = 500;

/**
 * Owns incident state. Every change is written to disk before callers broadcast it,
 * so a restarted relay can hand reconnecting screens the same state.
 */
class IncidentStore {
  constructor({ dir, venueId, now = () => new Date() }) {
    this.venueId = venueId;
    this.now = now;
    this.stateFile = path.join(dir, `incidents-${venueId}.json`);
    this.auditFile = path.join(dir, `audit-${venueId}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    this.state = this._load();
  }

  _load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return { revision: saved.revision || 0, current: { live: null, drill: null, ...saved.current }, requests: saved.requests || {} };
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read incident state ${this.stateFile}: ${err.message}`);
      return { revision: 0, current: { live: null, drill: null }, requests: {} };
    }
  }

  _persist() {
    const keys = Object.keys(this.state.requests);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_REQUESTS))) delete this.state.requests[key];
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  _audit(entry) {
    fs.appendFileSync(this.auditFile, `${JSON.stringify({ at: this.now().toISOString(), venueId: this.venueId, ...entry })}\n`);
  }

  snapshot() {
    return { live: this.state.current.live, drill: this.state.current.drill };
  }

  current(mode) {
    return this.state.current[mode] || null;
  }

  findById(incidentId) {
    return MODES.map((m) => this.state.current[m]).find((i) => i && i.id === incidentId) || null;
  }

  _remembered(requestId) {
    const ref = requestId && this.state.requests[requestId];
    return ref ? this.findById(ref) : null;
  }

  raise({ hazard, mode, source, actor, message, requestId }) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
    const repeat = this._remembered(requestId);
    if (repeat) return { incident: repeat, changed: false };

    const active = this.current(mode);
    if (active && active.state === 'active' && active.hazard === hazard) {
      return { incident: active, changed: false };
    }

    const incident = {
      id: crypto.randomUUID(),
      venueId: this.venueId,
      revision: ++this.state.revision,
      state: 'active',
      mode,
      hazard,
      source,
      raisedBy: actor,
      raisedAt: this.now().toISOString(),
      clearedBy: null,
      clearedAt: null,
      supersedes: active && active.state === 'active' ? active.id : null,
      message,
    };
    this.state.current[mode] = incident;
    if (requestId) this.state.requests[requestId] = incident.id;
    this._persist();
    this._audit({ action: 'raise', incidentId: incident.id, revision: incident.revision, mode, hazard, source, actor });
    return { incident, changed: true };
  }

  clear({ incidentId, actor }) {
    const incident = this.findById(incidentId);
    if (!incident) return { error: 'not_found' };
    if (incident.state === 'cleared') return { incident, changed: false };

    const cleared = {
      ...incident,
      state: 'cleared',
      revision: ++this.state.revision,
      clearedBy: actor,
      clearedAt: this.now().toISOString(),
    };
    this.state.current[incident.mode] = cleared;
    this._persist();
    this._audit({ action: 'clear', incidentId, revision: cleared.revision, mode: incident.mode, actor });
    return { incident: cleared, changed: true };
  }

  recentAudit(limit = 50) {
    try {
      return fs.readFileSync(this.auditFile, 'utf8').trim().split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }
}

module.exports = { IncidentStore, MODES };
