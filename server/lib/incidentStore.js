const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODES = ['live', 'drill'];
// Every accepted command is remembered for a day, so a delayed retry can never act twice.
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REMEMBERED_REQUESTS = 5000;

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
        prunedThrough: saved.prunedThrough || 0,
        outbox: saved.outbox || [],
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read incident state ${this.stateFile}: ${err.message}`);
      return { revision: 0, current: { live: null, drill: null }, requests: {}, prunedThrough: 0, outbox: [] };
    }
  }

  /** Writes and fsyncs a temp file, renames it over the state file, then fsyncs the folder so the rename survives power loss. */
  _write(state) {
    const tmp = `${this.stateFile}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(state, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.stateFile);
    this._syncDir();
  }

  _syncDir() {
    let fd;
    try {
      fd = fs.openSync(path.dirname(this.stateFile), 'r');
      fs.fsyncSync(fd);
    } catch {
      // Some platforms (Windows) cannot fsync a directory; the file itself is already synced.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /** Whether the data folder takes a synced write right now. Used by the readiness check. */
  probeWritable() {
    const probe = path.join(path.dirname(this.stateFile), '.write-probe');
    try {
      const fd = fs.openSync(probe, 'w');
      try {
        fs.writeSync(fd, String(Date.now()));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.unlinkSync(probe);
      return null;
    } catch (err) {
      return err.message;
    }
  }

  /** Retries any audit entries still waiting, then reports how many remain and how old the oldest is. */
  auditBacklog() {
    this._flushOutbox();
    const pending = this.state.outbox;
    const oldestMs = pending.length ? this.now().getTime() - Date.parse(pending[0].at) : 0;
    return { pending: pending.length, oldestSeconds: Math.round(oldestMs / 1000), error: this.auditError || null };
  }

  /** True when the audit log does not end mid-line (a crash during an append), so the next entry starts on its own line. */
  _auditEndsCleanly() {
    let fd;
    try {
      fd = fs.openSync(this.auditFile, 'r');
      const { size } = fs.fstatSync(fd);
      if (!size) return true;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      return last[0] === 10;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      throw err;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * Applies change() to a copy, writes it, then swaps it in. Throws without changing anything on failure.
   * A no-op (changed: false) still records its request id, so a later retry gets the same answer.
   */
  _commit(change) {
    const next = structuredClone(this.state);
    const { incident, audit, requestId, fingerprint, changed = true } = change(next);
    const nowMs = this.now().getTime();
    if (changed) {
      next.current[incident.mode] = incident;
      next.outbox.push({ at: new Date(nowMs).toISOString(), venueId: this.venueId, incidentId: incident.id, revision: incident.revision, ...audit });
    }
    if (requestId) next.requests[requestId] = { fingerprint, incident, changed, at: nowMs };
    const keys = Object.keys(next.requests);
    keys.forEach((key, i) => {
      const entry = next.requests[key];
      if ((entry.at || 0) >= nowMs - REQUEST_TTL_MS && i >= keys.length - MAX_REMEMBERED_REQUESTS) return;
      next.prunedThrough = Math.max(next.prunedThrough || 0, entry.at || 0);
      delete next.requests[key];
    });

    this._write(next);
    this.state = next;
    this._flushOutbox();
    return incident;
  }

  _flushOutbox() {
    if (!this.state.outbox.length) return;
    try {
      const lines = this.state.outbox.map((e) => `${JSON.stringify(e)}\n`).join('');
      fs.appendFileSync(this.auditFile, this._auditEndsCleanly() ? lines : `\n${lines}`);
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

  /**
   * The committed outcome of an earlier attempt with this request id, whatever has happened since.
   * An id we no longer remember is refused rather than treated as new, so it can never act twice.
   */
  _repeat(requestId, fingerprint, issuedAt) {
    if (!requestId) return null;
    const prior = this.state.requests[requestId];
    if (!prior) {
      if (!Number.isFinite(issuedAt)) throw new CommandError('invalid_request');
      const nowMs = this.now().getTime();
      if (issuedAt < nowMs - REQUEST_TTL_MS || issuedAt <= this.state.prunedThrough) throw new CommandError('request_expired');
      return null;
    }
    if (prior.fingerprint !== fingerprint) throw new CommandError('request_id_reused');
    const now = this.findById(prior.incident.id);
    return { incident: prior.incident, changed: false, superseded: !now || now.revision !== prior.incident.revision };
  }

  /**
   * Raises an incident. Raising a different hazard while one is active in the
   * same mode needs replaces=<active id>, so a delayed retry or a second
   * operator can never silently replace a newer alert.
   */
  raise({ hazard, mode, source, actor, message, requestId = null, issuedAt, replaces = null }) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
    const fingerprint = `raise:${actor}:${mode}:${hazard}:${replaces || ''}`;
    const repeat = this._repeat(requestId, fingerprint, issuedAt);
    if (repeat) return repeat;

    const active = this.current(mode);
    const isActive = active && active.state === 'active';
    if (isActive && active.hazard === hazard) return this._noop(active, requestId, fingerprint);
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
        phase: hazard === 'EARTHQUAKE' ? 'shelter' : 'evacuate',
        message,
      };
      return { incident: created, requestId, fingerprint, audit: { action: 'raise', mode, hazard, source, actor, supersedes: created.supersedes } };
    });
    return { incident, changed: true };
  }

  /** An accepted command that changes nothing. Its request id is still saved, so a retry stays a no-op. */
  _noop(incident, requestId, fingerprint) {
    if (requestId) this._commit(() => ({ incident, requestId, fingerprint, changed: false }));
    return { incident, changed: false };
  }

  clear({ incidentId, actor, requestId = null, issuedAt }) {
    const fingerprint = `clear:${actor}:${incidentId}`;
    const repeat = this._repeat(requestId, fingerprint, issuedAt);
    if (repeat) return repeat;

    const incident = this.findById(incidentId);
    if (!incident) throw new CommandError('not_found');
    if (incident.state === 'cleared') return this._noop(incident, requestId, fingerprint);

    const cleared = this._commit((next) => ({
      incident: { ...incident, state: 'cleared', revision: ++next.revision, clearedBy: actor, clearedAt: this.now().toISOString() },
      requestId,
      fingerprint,
      audit: { action: 'clear', mode: incident.mode, actor },
    }));
    return { incident: cleared, changed: true };
  }

  /** Moves an active incident to its next phase (shelter -> evacuate). A new revision every screen follows. */
  setPhase({ incidentId, phase, actor, requestId = null, issuedAt }) {
    const fingerprint = `phase:${actor}:${incidentId}:${phase}`;
    const repeat = this._repeat(requestId, fingerprint, issuedAt);
    if (repeat) return repeat;

    const incident = this.findById(incidentId);
    if (!incident) throw new CommandError('not_found');
    if (incident.state !== 'active') throw new CommandError('incident_cleared', incident);
    if (incident.phase === phase) return this._noop(incident, requestId, fingerprint);
    if (incident.phase !== 'shelter' || phase !== 'evacuate') throw new CommandError('invalid_phase', incident);

    const updated = this._commit((next) => ({
      incident: { ...incident, phase, revision: ++next.revision, phaseChangedBy: actor, phaseChangedAt: this.now().toISOString() },
      requestId,
      fingerprint,
      audit: { action: 'phase', mode: incident.mode, phase, actor },
    }));
    return { incident: updated, changed: true };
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
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a line cut short by a crash mid-append; the full entry was re-sent from the outbox
      }
      const key = `${entry.revision}:${entry.action}`;
      if (entry.revision != null && seen.has(key)) continue; // repeat from an outbox replayed after a crash
      seen.add(key);
      entries.push(entry);
    }
    return entries.slice(-limit);
  }
}

module.exports = { IncidentStore, CommandError, MODES };
