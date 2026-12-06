#!/usr/bin/env node
// Copies the relay's state (incidents, audit log, saved sign-outs) into a timestamped folder and
// checks every copy. Safe while the relay runs: state is replaced by rename, so a copy is never half-written.
// Usage: node scripts/backup.js [dataDir=server/data] [destRoot=backups]
// Restore: stop the relay, copy the files back into DATA_DIR, start it, check GET /relay/health.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PATTERN = /^(incidents-.+\.json|audit-.+\.jsonl|revoked-sessions-.+\.json)$/;

function backup(dataDir, destRoot, now = new Date()) {
  const files = fs.readdirSync(dataDir).filter((f) => PATTERN.test(f));
  if (!files.length) throw new Error(`no relay state files in ${dataDir}`);
  const dest = path.join(destRoot, `crowdshield-${now.toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(dest, { recursive: true });
  const manifest = {};
  for (const name of files) {
    const data = fs.readFileSync(path.join(dataDir, name));
    if (name.endsWith('.json')) JSON.parse(data); // a state file that does not parse is not a backup
    fs.writeFileSync(path.join(dest, name), data);
    const copy = fs.readFileSync(path.join(dest, name));
    if (!copy.equals(data)) throw new Error(`copy of ${name} does not match`);
    manifest[name] = crypto.createHash('sha256').update(data).digest('hex');
  }
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify({ createdAt: now.toISOString(), files: manifest }, null, 2));
  return { dest, files };
}

if (require.main === module) {
  const [dataDir = path.join(__dirname, '..', 'data'), destRoot = 'backups'] = process.argv.slice(2);
  try {
    const { dest, files } = backup(dataDir, destRoot);
    console.log(`Backed up ${files.length} files to ${dest}`);
  } catch (err) {
    console.error(`Backup failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { backup };
