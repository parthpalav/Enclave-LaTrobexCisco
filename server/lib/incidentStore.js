const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODES = ['live', 'drill'];
const MAX_REMEMBERED_REQUESTS = 500;

class CommandError extends Error {
  constructor(code, incident = null) {
    super(code);
    this.code = code;
    this.incident = incident;
  }
}

/**
 * Owns incident state. A change is built on a copy, written to disk, and only
 * then becomes the state callers read and broadcast. If the write fails the
 * relay keeps its previous state, so no screen ever sees an uncommitted alert.
 *
 * Audit entries ride in the same write (an outbox) and are copied to the audit
 * log afterwards, so a failed audit append can never undo or hide a commit.
 */
class IncidentStore {
  constructor({ dir, venueId, now = () => new Date() }) {
    this.venueId = venueId;
    this.now = now;
    this.stateFile = path.join(dir, `incidents-${venueId}.json`);
    this.auditFile = path.join(dir, `audit-${venueId}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    this.state = this._load();
    this._flushOutbox();
  }

  _load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return {
        revision: saved.revision || 0,
        current: { live: null, drill: null, ...saved.current },
        requests: saved.requests || {},
        outbox: saved.outbox || [],
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read incident state ${this.stateFile}: ${err.message}`);
      return { revision: 0, current: { live: null, drill: null }, requests: {}, outbox: [] };
    }
  }

  _write(state) {
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  /** Applies change() to a copy, writes it, then swaps it in. Throws without changing anything on failure. */
  _commit(change) {
    const next = structuredClone(this.state);
    const { incident, audit, requestId, fingerprint } = change(next);
    next.current[incident.mode] = incident;
    if (requestId) next.requests[requestId] = { fingerprint, incident };
    const keys = Object.keys(next.requests);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_REQUESTS))) delete next.requests[key];
    next.outbox.push({ at: this.now().toISOString(), venueId: this.venueId, incidentId: incident.id, revision: incident.revision, ...audit });

    this._write(next);
    this.state = next;
    this._flushOutbox();
    return incident;
  }

  _flushOutbox() {
    if (!this.state.outbox.length) return;
    try {
      fs.appendFileSync(this.auditFile, this.state.outbox.map((e) => `${JSON.stringify(e)}\n`).join(''));
    } catch (err) {
      this.auditError = err.message; // kept in the outbox and retried on the next commit or restart
      return;
    }
    this.auditError = null;
    this.state.outbox = [];
    try {
      this._write(this.state);
    } catch {
      // The entries stay in the file's outbox and are appended again after a restart; recentAudit drops the repeats.
    }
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

  /** The committed outcome of an earlier attempt with this request id, whatever has happened since. */
  _repeat(requestId, fingerprint) {
    const prior = requestId && this.state.requests[requestId];
    if (!prior) return null;
    if (prior.fingerprint !== fingerprint) throw new CommandError('request_id_reused');
    const now = this.findById(prior.incident.id);
    return { incident: prior.incident, changed: false, superseded: !now || now.revision !== prior.incident.revision };
  }

  /**
   * Raises an incident. Raising a different hazard while one is active in the
   * same mode needs replaces=<active id>, so a delayed retry or a second
   * operator can never silently replace a newer alert.
   */
  raise({ hazard, mode, source, actor, message, requestId = null, replaces = null }) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
    const fingerprint = `raise:${mode}:${hazard}:${replaces || ''}`;
    const repeat = this._repeat(requestId, fingerprint);
    if (repeat) return repeat;

    const active = this.current(mode);
    const isActive = active && active.state === 'active';
    if (isActive && active.hazard === hazard) return { incident: active, changed: false };
    if (isActive && replaces !== active.id) throw new CommandError('active_incident_exists', active);
    if (!isActive && replaces) throw new CommandError('nothing_to_replace', active);

    const incident = this._commit((next) => {
      const created = {
        id: crypto.randomUUID(),
        venueId: this.venueId,
        revision: ++next.revision,
        state: 'active',
        mode,
        hazard,
        source,
        raisedBy: actor,
        raisedAt: this.now().toISOString(),
        clearedBy: null,
        clearedAt: null,
        supersedes: isActive ? active.id : null,
        message,
      };
      return { incident: created, requestId, fingerprint, audit: { action: 'raise', mode, hazard, source, actor, supersedes: created.supersedes } };
    });
    return { incident, changed: true };
  }

  clear({ incidentId, actor, requestId = null }) {
    const fingerprint = `clear:${incidentId}`;
    const repeat = this._repeat(requestId, fingerprint);
    if (repeat) return repeat;

    const incident = this.findById(incidentId);
    if (!incident) throw new CommandError('not_found');
    if (incident.state === 'cleared') return { incident, changed: false };

    const cleared = this._commit((next) => ({
      incident: { ...incident, state: 'cleared', revision: ++next.revision, clearedBy: actor, clearedAt: this.now().toISOString() },
      requestId,
      fingerprint,
      audit: { action: 'clear', mode: incident.mode, actor },
    }));
    return { incident: cleared, changed: true };
  }

  recentAudit(limit = 50) {
    let lines;
    try {
      lines = fs.readFileSync(this.auditFile, 'utf8').trim().split('\n').filter(Boolean);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const seen = new Set();
    const entries = [];
    for (const line of lines) {
      const entry = JSON.parse(line);
      const key = `${entry.revision}:${entry.action}`;
      if (entry.revision != null && seen.has(key)) continue; // repeat from an outbox replayed after a crash
      seen.add(key);
      entries.push(entry);
    }
    return entries.slice(-limit);
  }
}

module.exports = { IncidentStore, CommandError, MODES };
