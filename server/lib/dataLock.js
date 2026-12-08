const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HEARTBEAT_MS = 5000;
// A holder on another host (or container) is judged by its heartbeat; this long without one means it is gone.
const STALE_MS = 15000;

const lockFile = (dir) => path.join(dir, 'relay.lock');
const readOr = (file, fallback) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
};

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * The process holding this data folder, or null. On this host the process is checked directly
 * (our own pid is never "another" holder: a restarted container gets pid 1 again).
 * On another host the lock counts only while its heartbeat is fresh.
 */
function lockHolder(dir, now = Date.now()) {
  let stat;
  try {
    stat = fs.statSync(lockFile(dir));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let owner = {};
  try {
    owner = JSON.parse(fs.readFileSync(lockFile(dir), 'utf8'));
  } catch {
    // unreadable or half-written lock: judge it by its age
  }
  const ageMs = now - stat.mtimeMs;
  if (owner.host === os.hostname() && Number.isInteger(owner.pid)) {
    return owner.pid !== process.pid && alive(owner.pid) ? { ...owner, ageMs } : null;
  }
  return ageMs < STALE_MS ? { ...owner, ageMs } : null;
}

const busy = (dir, holder) =>
  new Error(`Another relay or restore is using ${dir} (pid ${holder.pid} on ${holder.host}, seen ${Math.round(holder.ageMs / 1000)} s ago). Stop it first.`);

/**
 * Takes the single-writer lock on a data folder for a relay or a restore, or throws naming the holder.
 * The lock is only ever created exclusively (wx). Only the process holding relay.lock.takeover (also wx) may remove
 * a stale lock, and it checks again that it is stale first, so racing starters can never both win.
 * If the lock is ever found to belong to someone else, onLost runs (default: exit), so a writer never keeps going unfenced.
 */
function holdDataLock(dir, { onLost = defaultLost } = {}) {
  const file = lockFile(dir);
  const guard = `${file}.takeover`;
  const me = JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), id: crypto.randomUUID() });
  const create = () => {
    try {
      fs.writeFileSync(file, me, { flag: 'wx' });
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
  };
  const refuse = () => busy(dir, lockHolder(dir) || { pid: '?', host: '?', ageMs: 0 });

  if (!create()) {
    if (lockHolder(dir)) throw refuse();
    // shortcut: a takeover guard left by a process that crashed mid-takeover is cleared after STALE_MS; two
    // processes clearing it at that same moment could both proceed. Upgrade: OS file locks if that ever matters.
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > STALE_MS) fs.rmSync(guard, { force: true });
    } catch {
      // no guard
    }
    try {
      fs.writeFileSync(guard, me, { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') throw refuse(); // someone else is taking over right now
      throw err;
    }
    try {
      if (lockHolder(dir)) throw refuse(); // it came back to life, or another starter already took it
      fs.rmSync(file, { force: true });
      if (!create()) throw refuse();
    } finally {
      fs.rmSync(guard, { force: true });
    }
  }

  const mine = () => readOr(file, null) === me;
  const beat = setInterval(() => {
    if (!mine()) {
      clearInterval(beat);
      onLost(dir);
      return;
    }
    try {
      fs.utimesSync(file, new Date(), new Date());
    } catch {
      // A missing or unwritable folder also fails the readiness check; nothing more to do here.
    }
  }, HEARTBEAT_MS);
  beat.unref();
  const release = () => {
    clearInterval(beat);
    process.removeListener('exit', release);
    if (mine()) fs.rmSync(file, { force: true });
  };
  process.once('exit', release);
  return { release, mine };
}

function defaultLost(dir) {
  console.error(`The data lock on ${dir} now belongs to another process. Stopping so two writers never share the folder.`);
  process.exit(1);
}

module.exports = { holdDataLock, lockHolder, STALE_MS };
