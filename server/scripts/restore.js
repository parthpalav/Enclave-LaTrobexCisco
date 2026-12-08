#!/usr/bin/env node
// Restores a backup made by scripts/backup.js into a stopped relay's data folder.
// Refuses: a running relay on the folder, a manifest it does not know, a missing, changed or extra file,
// a backup for another venue, and a backup older than the state already there (unless --allow-older).
// The files it replaces are kept in <dataDir>/pre-restore-<time>/.
// Usage: node scripts/restore.js <backupDir> [dataDir=server/data] [--venue id] [--allow-older]
const fs = require('fs');
const path = require('path');
const { sha256, PATTERN, FORMAT } = require('./backup');
const { lockHolder } = require('../lib/dataLock');

const STATE = /^incidents-(.+)\.json$/;

/** Reads and checks a backup. Returns the manifest and file bytes, or throws saying what is wrong. */
function verifyBackup(backupDir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  } catch (err) {
    throw new Error(`no readable manifest.json in ${backupDir} (partial or not a backup): ${err.message}`);
  }
  if (manifest.format !== FORMAT) throw new Error(`backup format ${manifest.format} is not supported (expected ${FORMAT})`);
  const names = Object.keys(manifest.files || {});
  const extra = fs.readdirSync(backupDir).filter((f) => f !== 'manifest.json' && !names.includes(f));
  if (extra.length) throw new Error(`files not in the manifest: ${extra.join(', ')}`);
  const data = {};
  for (const name of names) {
    // The manifest is input: a name with a path in it could write outside the data folder.
    if (path.basename(name) !== name || !PATTERN.test(name)) throw new Error(`unexpected file name in manifest: ${name}`);
    const { sha256: want, size } = manifest.files[name];
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(backupDir, name));
    } catch {
      throw new Error(`${name} is missing from the backup`);
    }
    if (bytes.length !== size || sha256(bytes) !== want) throw new Error(`${name} does not match its checksum`);
    if (name.endsWith('.json')) JSON.parse(bytes);
    data[name] = bytes;
  }
  const states = names.filter((f) => STATE.test(f));
  if (states.length !== 1) throw new Error(`backup must hold one incidents-<venue>.json, found ${states.length}`);
  const state = JSON.parse(data[states[0]]);
  if (STATE.exec(states[0])[1] !== manifest.venueId || (state.revision || 0) !== manifest.revision) {
    throw new Error('state file does not match the manifest venue or revision');
  }
  return { manifest, data, stateName: states[0] };
}

function restore(backupDir, dataDir, { venue = null, allowOlder = false, now = new Date() } = {}) {
  const { manifest, data, stateName } = verifyBackup(backupDir);
  if (venue && venue !== manifest.venueId) throw new Error(`backup is for venue ${manifest.venueId}, not ${venue}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const holder = lockHolder(dataDir);
  if (holder) throw new Error(`a relay is still using ${dataDir} (pid ${holder.pid} on ${holder.host}); stop it first`);

  const currentFile = path.join(dataDir, stateName);
  let currentRevision = null;
  if (fs.existsSync(currentFile)) {
    try {
      currentRevision = JSON.parse(fs.readFileSync(currentFile, 'utf8')).revision || 0;
    } catch {
      currentRevision = null; // a damaged state file is the usual reason to restore
    }
  }
  if (currentRevision !== null && currentRevision > manifest.revision && !allowOlder) {
    throw new Error(`backup is at revision ${manifest.revision} but ${dataDir} is at ${currentRevision}; pass --allow-older to go back`);
  }

  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const staging = path.join(dataDir, `.restore-${stamp}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(data)) {
    const target = path.join(staging, name);
    const fd = fs.openSync(target, 'w', manifest.files[name].mode || 0o600);
    try {
      fs.writeSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (sha256(fs.readFileSync(target)) !== manifest.files[name].sha256) throw new Error(`staged ${name} does not match`);
  }

  const kept = path.join(dataDir, `pre-restore-${stamp}`);
  const old = fs.readdirSync(dataDir).filter((f) => PATTERN.test(f));
  if (old.length) {
    fs.mkdirSync(kept, { mode: 0o700 });
    for (const name of old) fs.renameSync(path.join(dataDir, name), path.join(kept, name));
  }
  // State last: until it lands, a relay started by mistake sees no state rather than a mix.
  for (const name of [...Object.keys(data).filter((n) => n !== stateName), stateName]) {
    fs.renameSync(path.join(staging, name), path.join(dataDir, name));
  }
  const dirFd = fs.openSync(dataDir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
  fs.rmSync(staging, { recursive: true, force: true });
  return { revision: manifest.revision, venueId: manifest.venueId, files: Object.keys(data), kept: old.length ? kept : null };
}

if (require.main === module) {
  const allowOlder = process.argv.includes('--allow-older');
  const args = process.argv.slice(2).filter((a) => a !== '--allow-older');
  const venueAt = args.indexOf('--venue');
  const venue = venueAt >= 0 ? args.splice(venueAt, 2)[1] : null;
  const [backupDir, dataDir = path.join(__dirname, '..', 'data')] = args;
  if (!backupDir) {
    console.error('Usage: node scripts/restore.js <backupDir> [dataDir] [--venue id] [--allow-older]');
    process.exit(1);
  }
  const started = Date.now();
  try {
    const out = restore(backupDir, dataDir, { venue, allowOlder });
    console.log(`Restored ${out.files.length} files for ${out.venueId} at revision ${out.revision} in ${Date.now() - started} ms`);
    if (out.kept) console.log(`Replaced files kept in ${out.kept}`);
  } catch (err) {
    console.error(`Restore refused: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { restore, verifyBackup };
