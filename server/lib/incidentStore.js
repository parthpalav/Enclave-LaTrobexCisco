const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODES = ['live', 'drill'];
// Every accepted command is remembered for a day, so a delayed retry can never act twice.
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REMEMBERED_REQUESTS = 5000;
// A new request id is accepted only if issuedAt (relay clock, as the client reckons it) is within this
// window of now. Anything a client could still be retrying after the relay forgot its id is far older,
// so a forgotten id can never act a second time. Clients set issuedAt from the relay's clock (session.serverTime).
const ACCEPT_WINDOW_MS = 5 * 60 * 1000;
// Incidents replaced in the current set are kept here, so staff can reconstruct them after a restart or restore.
const MAX_ARCHIVED = 50;
// A staff acknowledgement is a person saying they saw it and are responding. An escalation is a manual
// referral the person makes themselves: the relay records it and contacts nobody.
const STAFF_ACTIONS = ['acknowledge', 'escalate'];
const archived = ({ phaseMessages: _p, ...rest }) => rest;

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
        archive: saved.archive || [],
        staffActions: saved.staffActions || {},
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read incident state ${this.stateFile}: ${err.message}`);
      return { revision: 0, current: { live: null, drill: null }, requests: {}, prunedThrough: 0, outbox: [], archive: [], staffActions: {} };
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
      const previous = next.current[incident.mode];
      if (previous && previous.id !== incident.id) {
        next.archive = [...next.archive, archived(previous)].slice(-MAX_ARCHIVED);
        const kept = new Set([...next.archive.map((i) => i.id), ...MODES.map((m) => next.current[m]?.id)]);
        for (const id of Object.keys(next.staffActions)) if (!kept.has(id)) delete next.staffActions[id];
      }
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
    let fd;
    try {
      const lines = this.state.outbox.map((e) => `${JSON.stringify(e)}\n`).join('');
      const text = this._auditEndsCleanly() ? lines : `\n${lines}`;
      // Synced before the outbox is emptied, so a power cut can never lose an entry from both places.
      fd = fs.openSync(this.auditFile, 'a');
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } catch (err) {
      this.auditError = err.message; // kept in the outbox and retried on the next commit or restart
      return;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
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

  /** A current or archived incident. */
  findAny(incidentId) {
    return this.findById(incidentId) || this.state.archive.find((i) => i.id === incidentId) || null;
  }

  archivedIds() {
    return this.state.archive.map((i) => i.id);
  }

  /**
   * Every incident the relay can tell staff about, newest first. Current and archived ones carry their full
   * record; older ones are rebuilt from the audit log alone and marked evidence: 'audit_only'.
   */
  history() {
    const known = [...MODES.map((m) => this.state.current[m]).filter(Boolean), ...this.state.archive];
    const ids = new Set(known.map((i) => i.id));
    const list = known.map((i) => ({ ...incidentSummary(i), staffActions: (this.state.staffActions[i.id] || []).length, evidence: 'full' }));
    const older = new Map();
    for (const e of this.recentAudit(Infinity)) {
      if (!e.incidentId || ids.has(e.incidentId) || e.revision == null) continue;
      const s = older.get(e.incidentId) || { id: e.incidentId, mode: e.mode, hazard: null, state: 'unknown', raisedBy: null, raisedAt: null, clearedBy: null, clearedAt: null, revision: 0, evidence: 'audit_only' };
      if (e.action === 'raise') Object.assign(s, { hazard: e.hazard, raisedBy: e.actor, raisedAt: e.at, state: 'active' });
      if (e.action === 'clear') Object.assign(s, { clearedBy: e.actor, clearedAt: e.at, state: 'cleared' });
      s.revision = Math.max(s.revision, e.revision);
      older.set(e.incidentId, s);
    }
    return [...list, ...older.values()].sort((a, b) => String(b.raisedAt).localeCompare(String(a.raisedAt)));
  }

  /** What happened to one incident: its record, every audit entry about it, and staff follow-through. Null if unknown. */
  timeline(incidentId) {
    const events = this.recentAudit(Infinity).filter((e) => e.incidentId === incidentId);
    const incident = this.findAny(incidentId);
    if (!incident && !events.length) return null;
    return {
      incident: incident ? incidentSummary(incident) : null,
      evidence: incident ? 'full' : 'audit_only',
      events,
      staffActions: this.state.staffActions[incidentId] || [],
    };
  }

  /**
   * Records a staff acknowledgement or a manual escalation against one incident revision. It never changes the
   * incident or what screens show. A revision that is no longer the incident's latest is refused, so an action
   * taken on what an operator saw can not attach to a newer phase; a retried request id answers as before.
   */
  recordStaffAction({ incidentId, revision, action, actor, note = '', requestId, issuedAt }) {
    if (!STAFF_ACTIONS.includes(action)) throw new CommandError('invalid_request');
    const fingerprint = `staff:${actor}:${incidentId}:${revision}:${action}`;
    const prior = this.state.requests[requestId];
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new CommandError('request_id_reused');
      return { staffAction: prior.staffAction, replayed: true };
    }
    this._checkNewRequest(issuedAt);
    const incident = this.findAny(incidentId);
    if (!incident) throw new CommandError('not_found');
    if (incident.revision !== revision) throw new CommandError('revision_changed', incidentSummary(incident));
    const nowMs = this.now().getTime();
    const entry = { id: crypto.randomUUID(), action, incidentId, incidentRevision: revision, mode: incident.mode, actor, at: new Date(nowMs).toISOString(), note };
    const next = structuredClone(this.state);
    next.staffActions[incidentId] = [...(next.staffActions[incidentId] || []), entry];
    next.requests[requestId] = { fingerprint, staffAction: entry, at: nowMs };
    // incidentRevision, not revision: several people may act on one revision, and the audit reader merges repeats by revision.
    next.outbox.push({ at: entry.at, venueId: this.venueId, action: `staff_${action}`, incidentId, incidentRevision: revision, mode: incident.mode, actor, note });
    this._write(next);
    this.state = next;
    this._flushOutbox();
    return { staffAction: entry };
  }

  /**
   * The committed outcome of an earlier attempt with this request id, whatever has happened since.
   * It is the original answer (changed as it was then), marked replayed, so a retry after a lost
   * acknowledgement confirms the action instead of reporting "nothing changed".
   * An unknown id is accepted only inside the window, so an id we have forgotten can never act twice.
   */
  _repeat(requestId, fingerprint, issuedAt) {
    if (!requestId) return null;
    const prior = this.state.requests[requestId];
    if (!prior) {
      this._checkNewRequest(issuedAt);
      return null;
    }
    if (prior.fingerprint !== fingerprint) throw new CommandError('request_id_reused');
    const now = this.findById(prior.incident.id);
    const superseded = !now || now.revision !== prior.incident.revision;
    return { incident: prior.incident, changed: prior.changed !== false, replayed: true, ...(superseded ? { superseded: true } : {}) };
  }

  /** A request id the relay has not seen is accepted only inside the window, so a forgotten id can never act twice. */
  _checkNewRequest(issuedAt) {
    if (!Number.isFinite(issuedAt)) throw new CommandError('invalid_request');
    const nowMs = this.now().getTime();
    if (issuedAt > nowMs + ACCEPT_WINDOW_MS) throw new CommandError('clock_skew');
    if (issuedAt < nowMs - ACCEPT_WINDOW_MS || issuedAt <= this.state.prunedThrough) throw new CommandError('request_expired');
  }

  /**
   * Raises an incident. Raising a different hazard while one is active in the
   * same mode needs replaces=<active id>, so a delayed retry or a second
   * operator can never silently replace a newer alert.
   * phaseMessages holds the frozen wording per phase (see venue.buildPhaseMessages);
   * expectedDevices is the enrolled-screen roster this incident is measured against.
   */
  raise({ hazard, mode, source, actor, phaseMessages, expectedDevices = [], requestId = null, issuedAt, replaces = null }) {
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
        phase: phaseMessages.shelter ? 'shelter' : 'evacuate',
        message: phaseMessages.shelter || phaseMessages.evacuate,
        phaseMessages,
        expectedDevices,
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

    const nowMs = this.now().getTime();
    const showFor = incident.phaseMessages?.allClear?.showForSeconds;
    const cleared = this._commit((next) => ({
      // An incident saved before all-clear wording existed keeps its last message; screens then show their idle view.
      // allClearUntil is the relay's deadline for the all-clear; screens count down to it on the relay's clock.
      incident: { ...incident, state: 'cleared', message: incident.phaseMessages?.allClear || incident.message, revision: ++next.revision, clearedBy: actor, clearedAt: new Date(nowMs).toISOString(), allClearUntil: showFor ? new Date(nowMs + showFor * 1000).toISOString() : null },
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
    // Never guess the next instruction: an incident saved without it must be ended and raised again.
    const message = incident.phaseMessages?.[phase];
    if (!message) throw new CommandError('phase_message_missing', incident);

    const updated = this._commit((next) => ({
      incident: { ...incident, phase, message, revision: ++next.revision, phaseChangedBy: actor, phaseChangedAt: this.now().toISOString() },
      requestId,
      fingerprint,
      audit: { action: 'phase', mode: incident.mode, phase, actor },
    }));
    return { incident: updated, changed: true };
  }

  /**
   * Records an action that is not an incident transition (screen enroll or revoke) in the same audit log,
   * through the same outbox, so it survives a crash like any incident entry. Throws if it cannot be saved.
   */
  appendAudit(audit) {
    const next = structuredClone(this.state);
    next.outbox.push({ at: this.now().toISOString(), venueId: this.venueId, ...audit });
    this._write(next);
    this.state = next;
    this._flushOutbox();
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

/** The parts of an incident staff need in a list or timeline, with the venue config revision its wording came from. */
function incidentSummary(i) {
  const { id, mode, hazard, state, phase, source, raisedBy, raisedAt, phaseChangedBy, phaseChangedAt, clearedBy, clearedAt, revision, supersedes, expectedDevices = [] } = i;
  return { id, mode, hazard, state, phase, source, raisedBy, raisedAt, phaseChangedBy: phaseChangedBy || null, phaseChangedAt: phaseChangedAt || null, clearedBy, clearedAt, revision, supersedes, expectedDevices, venueRevision: i.message?.venueRevision || null };
}

module.exports = { IncidentStore, CommandError, MODES, ACCEPT_WINDOW_MS, STAFF_ACTIONS };
