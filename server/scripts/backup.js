#!/usr/bin/env node
// Takes a consistent checkpoint of the relay's data folder (incident state, audit log, saved sign-outs,
// enrolled-screen sessions) into a private, timestamped folder with a checked manifest.
// Safe while the relay runs: the state file is read before and after everything else, and the copy is
// kept only if no commit happened in between and the audit log is not ahead of the state.
// Usage: node scripts/backup.js [dataDir=server/data] [destRoot=backups] [--keep N]
// Restore with scripts/restore.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PATTERN = /^(incidents-.+\.json|audit-.+\.jsonl|revoked-sessions-.+\.json|displays-.+\.json|receipts-.+\.json|push-subscriptions-.+\.json)$/;
const STATE = /^incidents-(.+)\.json$/;
const FORMAT = 1;
const ATTEMPTS = 5;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Highest revision in an audit log. A line torn by a crash is skipped, as the relay does. */
function auditRevision(text) {
  let max = 0;
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line);
      if (Number.isInteger(entry.revision)) max = Math.max(max, entry.revision);
    } catch {
      // blank or torn line
    }
  }
  return max;
}

/**
 * One coherent read of every relay file, or null if any write landed while reading.
 * Every file is read twice; the copy counts only if both passes match, which also fences
 * sign-outs and screen enrollments, not just incident commits.
 */
function readCheckpoint(dataDir, readFile) {
  const names = fs.readdirSync(dataDir).filter((f) => PATTERN.test(f)).sort();
  const states = names.filter((f) => STATE.test(f));
  if (states.length !== 1) throw new Error(`expected one incidents-<venue>.json in ${dataDir}, found ${states.length}`);
  const stateName = states[0];
  const read = () => Object.fromEntries(names.map((name) => [name, readFile(path.join(dataDir, name))]));
  const data = read();
  const again = read();
  if (names.some((name) => !data[name].equals(again[name]))) return null;
  const after = data[stateName];

  const state = JSON.parse(after); // a state file that does not parse is not a backup
  for (const name of names) if (name.endsWith('.json')) JSON.parse(data[name]);
  const auditName = names.find((f) => f.startsWith('audit-'));
  // The relay writes state before the audit, so an audit entry newer than the state means the reads straddled a commit.
  if (auditName && auditRevision(data[auditName].toString('utf8')) > (state.revision || 0)) return null;
  return { venueId: STATE.exec(stateName)[1], revision: state.revision || 0, data };
}

function backup(dataDir, destRoot, { now = new Date(), keep = null, readFile = fs.readFileSync } = {}) {
  const data = path.resolve(dataDir);
  const root = path.resolve(destRoot);
  if (root === data || root.startsWith(`${data}${path.sep}`)) {
    throw new Error(`backups must not live inside the data folder (${data}); use a separate volume or disk`);
  }
  let checkpoint = null;
  for (let i = 0; i < ATTEMPTS && !checkpoint; i += 1) checkpoint = readCheckpoint(data, readFile);
  if (!checkpoint) throw new Error(`incident state kept changing during ${ATTEMPTS} attempts; no backup written, try again`);

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dest = path.join(root, `crowdshield-${now.toISOString().replace(/[:.]/g, '-')}`);
  // Written to a hidden folder and renamed at the end, so a half-written backup never looks complete.
  const staging = path.join(root, `.partial-${path.basename(dest)}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  const files = {};
  for (const [name, bytes] of Object.entries(checkpoint.data)) {
    const target = path.join(staging, name);
    writeSynced(target, bytes);
    if (!fs.readFileSync(target).equals(bytes)) throw new Error(`copy of ${name} does not match`);
    files[name] = { sha256: sha256(bytes), size: bytes.length, mode: fs.statSync(path.join(data, name)).mode & 0o777 };
  }
  const manifest = { format: FORMAT, createdAt: now.toISOString(), venueId: checkpoint.venueId, revision: checkpoint.revision, files };
  writeSynced(path.join(staging, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2)));
  fs.renameSync(staging, dest);

  const warnings = [];
  if (fs.statSync(root).dev === fs.statSync(data).dev) warnings.push('backup is on the same disk as the data; copy it off this machine');
  const pruned = keep ? prune(root, keep) : [];
  return { dest, files: Object.keys(files), manifest, warnings, pruned };
}

function writeSynced(file, bytes) {
  const fd = fs.openSync(file, 'w', 0o600);
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Keeps the newest `keep` complete backups and deletes older ones. */
function prune(root, keep) {
  const all = fs.readdirSync(root).filter((f) => f.startsWith('crowdshield-')).sort();
  const old = all.slice(0, Math.max(0, all.length - keep));
  for (const name of old) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  return old;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const keepAt = args.indexOf('--keep');
  const keep = keepAt >= 0 ? Number(args.splice(keepAt, 2)[1]) : null;
  if (keep !== null && !(Number.isInteger(keep) && keep > 0)) {
    console.error('--keep needs a positive whole number');
    process.exit(1);
  }
  const [dataDir = path.join(__dirname, '..', 'data'), destRoot = 'backups'] = args;
  try {
    const { dest, files, manifest, warnings, pruned } = backup(dataDir, destRoot, { keep });
    console.log(`Backed up ${files.length} files at revision ${manifest.revision} to ${dest}`);
    for (const w of warnings) console.warn(`Warning: ${w}`);
    if (pruned.length) console.log(`Removed ${pruned.length} older backups`);
  } catch (err) {
    console.error(`Backup failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { backup, sha256, PATTERN, FORMAT };
