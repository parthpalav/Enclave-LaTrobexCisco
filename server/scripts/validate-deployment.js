#!/usr/bin/env node
// Checks a venue config and a deployment environment together before a release is switched on, and prints a
// report the release owner can act on and keep. Exit 1 if anything blocks the release.
//
//   node scripts/validate-deployment.js --env ../deploy/.env [--venue venue.json] [--crowdvision https://user:pass@site/api/v1] [--json]
const fs = require('fs');
const path = require('path');
const { loadVenue } = require('../lib/venue');
const { checkDeployment } = require('../lib/deployment');

/** KEY=value lines as Compose reads them; surrounding quotes are dropped. */
function readEnvFile(file) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

async function fetchCameras(url) {
  const u = new URL(`${url.replace(/\/$/, '')}/camera/list`);
  const headers = {};
  if (u.username) headers.Authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
  u.username = u.password = '';
  const res = await fetch(u, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`CrowdVision answered ${res.status}`);
  return res.json();
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const env = arg('--env') ? readEnvFile(arg('--env')) : process.env;
  const venueFile = arg('--venue') || env.VENUE_CONFIG || path.join(__dirname, '..', 'config', 'venue.json');
  let report;
  try {
    const venue = loadVenue(venueFile);
    let cameras = null;
    const extra = [];
    if (arg('--crowdvision')) {
      try {
        cameras = await fetchCameras(arg('--crowdvision'));
      } catch (err) {
        extra.push(`CrowdVision camera list could not be read: ${err.message}`);
      }
    }
    report = checkDeployment(venue, env, { cameras });
    report.errors.push(...extra);
    report.ok = report.errors.length === 0;
  } catch (err) {
    report = { ok: false, errors: [err.message], warnings: [] };
  }
  report.checkedAt = new Date().toISOString();
  report.venueFile = venueFile;

  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const lines = [`Deployment check for ${report.venue ? `${report.venue.name} (${report.venue.id}, config ${report.venue.revision})` : venueFile}`];
    if (report.venue) {
      lines.push(`Mode: ${report.live ? 'LIVE alerts enabled' : 'drills only'}`);
      lines.push(`Named operators: ${report.operators.join(', ') || 'none (shared drill password only)'}`);
      lines.push(`Enrolled screens: ${report.screens.map((d) => `${d.id} (${d.audience})`).join(', ') || 'none'}`);
      lines.push(`Camera: ${report.camera.cameraId}, approved source ${report.camera.sourceFingerprint || 'not set'}`);
      lines.push('Routes once people move (safety owner to confirm):');
      for (const r of report.routes) {
        const stepFree = r.stepFree === null ? '' : r.stepFree ? ', step-free' : `, NOT step-free; alternative ${r.stepFreeAlternative || 'none'}`;
        lines.push(`  ${r.hazard}: "${r.headline}" -> ${r.destination}${stepFree}`);
      }
    }
    for (const e of report.errors) lines.push(`ERROR   ${e}`);
    for (const w of report.warnings) lines.push(`WARNING ${w}`);
    lines.push(report.ok ? 'Result: no blocking problems. Record the warnings the release owner accepts.' : `Result: ${report.errors.length} blocking problem(s). Fix them before switching this release on.`);
    console.log(lines.join('\n'));
  }
  return report.ok ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => process.exit(code));

module.exports = { main, readEnvFile };
