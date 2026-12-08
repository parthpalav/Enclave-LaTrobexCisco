const fs = require('fs');
const os = require('os');
const path = require('path');

const HEARTBEAT_MS = 5000;
// A holder on another host (or container) is judged by its heartbeat; this long without one means it is gone.
const STALE_MS = 15000;

const lockFile = (dir) => path.join(dir, 'relay.lock');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * The relay holding this data folder, or null. On this host the process is checked directly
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

/** Takes the single-writer lock on a data folder, or throws naming the relay that holds it. */
function holdDataLock(dir) {
  const file = lockFile(dir);
  const holder = lockHolder(dir);
  if (holder) {
    throw new Error(`Another relay is using ${dir} (pid ${holder.pid} on ${holder.host}, seen ${Math.round(holder.ageMs / 1000)} s ago). Stop it first.`);
  }
  try {
    fs.unlinkSync(file); // stale
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const me = { pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() };
  // wx: if two relays start at once, only one creates the file.
  fs.writeFileSync(file, JSON.stringify(me), { flag: 'wx' });
  const beat = setInterval(() => {
    try {
      fs.utimesSync(file, new Date(), new Date());
    } catch {
      // A missing or unwritable folder also fails the readiness check; nothing more to do here.
    }
  }, HEARTBEAT_MS);
  beat.unref();
  const release = () => {
    clearInterval(beat);
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === me.pid) fs.unlinkSync(file);
    } catch {
      // already gone
    }
  };
  process.once('exit', release);
  return { release };
}

module.exports = { holdDataLock, lockHolder, STALE_MS };
