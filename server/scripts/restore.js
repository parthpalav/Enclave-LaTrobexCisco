#!/usr/bin/env node
// Restores a backup made by scripts/backup.js into a stopped relay's data folder.
// Refuses: a running relay or restore on the folder, a manifest it does not know, a missing, changed or extra
// file, a backup for another venue, and a backup older than the state already there (unless --allow-older).
// Holds the data lock for the whole restore. Before it moves anything it writes restore-in-progress.json; a relay
// will not start while that marker exists, and --recover finishes or undoes the interrupted switch.
// Sign-outs are merged (a sign-out made after the backup stays signed out) and the current enrolled-screen
// sessions are kept, so a rollback never brings back a session someone ended.
// The files it replaces are kept in <dataDir>/pre-restore-<time>/.
// Usage: node scripts/restore.js <backupDir> [dataDir=server/data] [--venue id] [--allow-older]
//        node scripts/restore.js --recover [dataDir]
const fs = require('fs');
const path = require('path');
const { sha256, PATTERN, FORMAT } = require('./backup');
const { holdDataLock } = require('../lib/dataLock');

const STATE = /^incidents-(.+)\.json$/;
const MARKER = 'restore-in-progress.json';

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

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

function writeSynced(file, bytes, mode = 0o600) {
  const fd = fs.openSync(file, 'w', mode);
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Security state is never rolled back: sign-outs are merged, and current screen sessions are kept. */
function keepSecurityState(dataDir, data, venueId) {
  const out = { ...data };
  const revokedName = `revoked-sessions-${venueId}.json`;
  const current = readJson(path.join(dataDir, revokedName));
  if (current) out[revokedName] = Buffer.from(JSON.stringify({ ...(data[revokedName] ? JSON.parse(data[revokedName]) : {}), ...current }));
  const displaysName = `displays-${venueId}.json`;
  if (readJson(path.join(dataDir, displaysName))) out[displaysName] = fs.readFileSync(path.join(dataDir, displaysName));
  return out;
}

/** Read and verify the whole checkpoint before replacing any live file. */
function readCheckpoint(dir, hashes) {
  const files = {};
  for (const [name, digest] of Object.entries(hashes)) {
    const file = path.join(dir, name);
    try {
      const bytes = fs.readFileSync(file);
      if (sha256(bytes) !== digest) return null;
      files[name] = { bytes, mode: fs.statSync(file).mode & 0o777 };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  return files;
}

/** Both checkpoints stay intact until a complete switch has reached disk. */
function activate(dataDir, marker, beforeInstall) {
  if (!marker.oldFiles) throw new Error('legacy restore marker; preserve the data folder and recover with the tool that created it');
  const staging = path.join(dataDir, marker.staging);
  const candidate = readCheckpoint(staging, marker.files);
  const files = candidate || readCheckpoint(path.join(dataDir, marker.kept), marker.oldFiles);
  if (!files) throw new Error('neither restore checkpoint is complete; the relay remains blocked');

  const names = Object.keys(files);
  const ordered = names.filter((name) => name !== marker.stateName);
  if (files[marker.stateName]) ordered.push(marker.stateName);
  const pending = path.join(dataDir, `${MARKER}.install`);
  for (const name of ordered) {
    beforeInstall?.(name);
    fs.rmSync(pending, { force: true });
    writeSynced(pending, files[name].bytes, files[name].mode);
    fs.renameSync(pending, path.join(dataDir, name));
  }
  for (const name of fs.readdirSync(dataDir).filter((entry) => PATTERN.test(entry))) {
    if (!Object.hasOwn(files, name)) fs.rmSync(path.join(dataDir, name));
  }
  syncDir(dataDir);
  fs.rmSync(path.join(dataDir, MARKER));
  syncDir(dataDir);
  fs.rmSync(staging, { recursive: true, force: true });
  return { rolledBack: !candidate };
}

function lockOrExplain(dataDir) {
  try {
    return holdDataLock(dataDir, { onLost: () => {} });
  } catch (err) {
    throw new Error(`a relay is still using ${dataDir}; stop it first (${err.message})`);
  }
}

function restore(backupDir, dataDir, { venue = null, allowOlder = false, now = new Date(), hooks = {} } = {}) {
  const { manifest, data, stateName } = verifyBackup(backupDir);
  if (venue && venue !== manifest.venueId) throw new Error(`backup is for venue ${manifest.venueId}, not ${venue}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const lock = lockOrExplain(dataDir);
  try {
    if (fs.existsSync(path.join(dataDir, MARKER))) {
      throw new Error(`an earlier restore into ${dataDir} was interrupted; run "node scripts/restore.js --recover ${dataDir}" first`);
    }
    const current = readJson(path.join(dataDir, stateName));
    const currentRevision = current ? current.revision || 0 : null; // a damaged state file is the usual reason to restore
    if (currentRevision !== null && currentRevision > manifest.revision && !allowOlder) {
      throw new Error(`backup is at revision ${manifest.revision} but ${dataDir} is at ${currentRevision}; pass --allow-older to go back`);
    }

    const final = keepSecurityState(dataDir, data, manifest.venueId);
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const marker = { stamp, staging: `.restore-${stamp}`, kept: `pre-restore-${stamp}`, stateName, revision: manifest.revision, files: {}, oldFiles: {} };
    const staging = path.join(dataDir, marker.staging);
    fs.rmSync(staging, { recursive: true, force: true }); // left by a restore that stopped before switching anything
    fs.mkdirSync(staging, { mode: 0o700 });
    for (const [name, bytes] of Object.entries(final)) {
      writeSynced(path.join(staging, name), bytes, manifest.files[name]?.mode || 0o600);
      marker.files[name] = sha256(bytes);
      if (sha256(fs.readFileSync(path.join(staging, name))) !== marker.files[name]) throw new Error(`staged ${name} does not match`);
    }
    syncDir(staging);

    const kept = path.join(dataDir, marker.kept);
    const old = fs.readdirSync(dataDir).filter((f) => PATTERN.test(f));
    if (old.length) fs.mkdirSync(kept, { mode: 0o700 });
    for (const name of old) {
      const source = path.join(dataDir, name);
      const bytes = fs.readFileSync(source);
      writeSynced(path.join(kept, name), bytes, fs.statSync(source).mode & 0o777);
      marker.oldFiles[name] = sha256(bytes);
    }
    if (old.length) syncDir(kept);

    const markerFile = path.join(dataDir, MARKER);
    writeSynced(`${markerFile}.tmp`, Buffer.from(JSON.stringify(marker, null, 2)));
    fs.renameSync(`${markerFile}.tmp`, markerFile);
    syncDir(dataDir);

    hooks.beforeActivate?.();
    const { rolledBack } = activate(dataDir, marker, hooks.beforeInstall);
    if (rolledBack) throw new Error('the staged copy could not be put in place; the previous files were put back');
    return { revision: manifest.revision, venueId: manifest.venueId, files: Object.keys(final), kept: old.length ? kept : null };
  } finally {
    lock.release();
  }
}

/** Finishes or undoes a restore that was interrupted after it wrote its marker. */
function recover(dataDir) {
  if (!fs.existsSync(dataDir)) return { recovered: false };
  const lock = lockOrExplain(dataDir);
  try {
    let marker;
    try {
      marker = JSON.parse(fs.readFileSync(path.join(dataDir, MARKER), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { recovered: false };
      throw err;
    }
    return { recovered: true, ...activate(dataDir, marker) };
  } finally {
    lock.release();
  }
}

if (require.main === module) {
  const allowOlder = process.argv.includes('--allow-older');
  const recovering = process.argv.includes('--recover');
  const args = process.argv.slice(2).filter((a) => a !== '--allow-older' && a !== '--recover');
  const venueAt = args.indexOf('--venue');
  const venue = venueAt >= 0 ? args.splice(venueAt, 2)[1] : null;
  const defaultData = path.join(__dirname, '..', 'data');
  const started = Date.now();
  try {
    if (recovering) {
      const dataDir = args[0] || defaultData;
      const out = recover(dataDir);
      console.log(!out.recovered ? `No interrupted restore in ${dataDir}` : out.rolledBack ? 'Interrupted restore undone: the previous files are back' : 'Interrupted restore completed');
    } else {
      const [backupDir, dataDir = defaultData] = args;
      if (!backupDir) {
        console.error('Usage: node scripts/restore.js <backupDir> [dataDir] [--venue id] [--allow-older] | --recover [dataDir]');
        process.exit(1);
      }
      const out = restore(backupDir, dataDir, { venue, allowOlder });
      console.log(`Restored ${out.files.length} files for ${out.venueId} at revision ${out.revision} in ${Date.now() - started} ms`);
      if (out.kept) console.log(`Replaced files kept in ${out.kept}`);
    }
  } catch (err) {
    console.error(`Restore refused: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { restore, recover, verifyBackup, MARKER };
