const fs = require('fs');
const crypto = require('crypto');

const ENROLLMENT_TTL_MS = 10 * 60 * 1000;

const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const secret = () => crypto.randomBytes(24).toString('base64url');

/**
 * Enrolled screens (billboards). The roster comes from MANAGED_DISPLAYS. A screen
 * joins with a one-time code an operator creates; the code is swapped for a
 * session secret the screen keeps in its own storage, so no reusable credential
 * ever sits in a URL. Only hashes are saved. Re-enrolling or revoking a screen
 * ends its previous session at once.
 */
class DisplayRegistry {
  constructor({ file, displays, now = () => Date.now() }) {
    this.file = file;
    this.displays = displays;
    this.now = now;
    this.codes = new Map(); // hash(code) -> { deviceId, expiresAt, by }. Memory only: a restart voids open codes.
    this.sessions = this._load(); // deviceId -> { sessionHash, enrolledAt, enrolledBy }
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw new Error(`Cannot read display sessions ${this.file}: ${err.message}`);
    }
  }

  /** Throws if the file can not be written, so enroll and revoke never report a change they did not save. */
  _save(sessions) {
    const tmp = `${this.file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(sessions, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    this.sessions = sessions;
  }

  find(deviceId) {
    return this.displays.find((d) => d.id === deviceId) || null;
  }

  /** A fresh one-time code for a rostered screen. Any earlier unused code for it stops working. */
  createEnrollment(deviceId, by) {
    if (!this.find(deviceId)) return null;
    for (const [key, c] of this.codes) if (c.deviceId === deviceId || c.expiresAt <= this.now()) this.codes.delete(key);
    const code = secret();
    const expiresAt = this.now() + ENROLLMENT_TTL_MS;
    this.codes.set(hash(code), { deviceId, expiresAt, by });
    return { code, expiresAt };
  }

  /** Swaps a valid code for a session. The code is spent whatever happens next. */
  enroll(code) {
    if (typeof code !== 'string') return null;
    const key = hash(code);
    const pending = this.codes.get(key);
    this.codes.delete(key);
    if (!pending || pending.expiresAt <= this.now()) return null;
    const display = this.find(pending.deviceId);
    if (!display) return null;
    const session = secret();
    this._save({
      ...this.sessions,
      [display.id]: { sessionHash: hash(session), enrolledAt: new Date(this.now()).toISOString(), enrolledBy: pending.by },
    });
    return { deviceId: display.id, audience: display.audience, session };
  }

  /** The rostered screen this session belongs to, or null. */
  verify(deviceId, session) {
    const saved = this.sessions[deviceId];
    const display = this.find(deviceId);
    if (!saved || !display || typeof session !== 'string') return null;
    return crypto.timingSafeEqual(Buffer.from(hash(session)), Buffer.from(saved.sessionHash)) ? display : null;
  }

  revoke(deviceId) {
    if (!this.find(deviceId)) return false;
    for (const [key, c] of this.codes) if (c.deviceId === deviceId) this.codes.delete(key);
    const { [deviceId]: _gone, ...rest } = this.sessions;
    this._save(rest);
    return true;
  }

  /** Roster for operators: no secrets. */
  list() {
    return this.displays.map((d) => {
      const s = this.sessions[d.id];
      return { id: d.id, audience: d.audience, enrolled: Boolean(s), enrolledAt: s?.enrolledAt || null, enrolledBy: s?.enrolledBy || null };
    });
  }
}

module.exports = { DisplayRegistry, ENROLLMENT_TTL_MS };
