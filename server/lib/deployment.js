const { HAZARDS, liveReadiness, buildPhaseMessages } = require('./venue');
const { parseAccounts } = require('./auth');
const { parseManagedDisplays } = require('../socket/socketHandler');

// Values copied from deploy/.env.example that were never replaced.
const PLACEHOLDERS = ['change-me', 'change-me-too', 'generate-with-openssl-rand-hex-32'];

/** Why the relay must not start with LIVE_ALERTS=enabled. The relay itself refuses to start on any of these. */
function liveProblems(venue, env) {
  const problems = liveReadiness(venue);
  if (!env.OPERATOR_ACCOUNTS) problems.push('OPERATOR_ACCOUNTS must name each operator (the shared password only runs drills)');
  if (!env.CROWDSHIELD_SECRET) problems.push('CROWDSHIELD_SECRET must be set so sessions and sign-outs survive restarts');
  return problems;
}

/**
 * Checks the venue config and the environment together, before a release is switched on.
 * errors block the release; warnings are things the release owner must accept in writing.
 * cameras is CrowdVision's /camera/list answer when it was reachable, else null.
 */
function checkDeployment(venue, env, { cameras = null } = {}) {
  const live = env.LIVE_ALERTS === 'enabled';
  const errors = [];
  const warnings = [];
  const liveOnly = (text) => (live ? errors : warnings).push(text);

  if (live) errors.push(...liveProblems(venue, env));
  else warnings.push('LIVE_ALERTS is not enabled: this deployment runs drills only');
  if (venue.isExample) liveOnly('the venue is the packaged example: its wording, routes and contact are not approved for this site');

  for (const key of ['OPERATOR_PASSWORD', 'CROWDSHIELD_SECRET', 'POSTGRES_PASSWORD']) {
    if (PLACEHOLDERS.includes(env[key])) errors.push(`${key} is still the example value from deploy/.env.example`);
  }
  if ('CAMERA_ADMIN_HASH' in env && !/^\$2[aby]\$/.test(env.CAMERA_ADMIN_HASH)) {
    errors.push('CAMERA_ADMIN_HASH is not a caddy hash-password output, so the camera admin login would not work');
  }
  if (env.CROWDSHIELD_SECRET && env.CROWDSHIELD_SECRET.length < 32) errors.push('CROWDSHIELD_SECRET is shorter than 32 characters (use openssl rand -hex 32)');

  if (!env.VAPID_PUBLIC_KEY && !env.VAPID_PRIVATE_KEY) warnings.push('web push is off (no VAPID keys): attendee phones only get alerts while the page is open');
  else if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) errors.push('set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, or neither');
  else if (!/^(mailto:|https:\/\/)/.test(env.VAPID_SUBJECT || '')) errors.push('VAPID_SUBJECT must be a mailto: or https:// contact for the push services');

  let accounts = [];
  try {
    accounts = parseAccounts(env.OPERATOR_ACCOUNTS);
  } catch (err) {
    errors.push(err.message);
  }
  const names = accounts.map((a) => a.name.toLowerCase());
  if (new Set(names).size !== names.length) errors.push('OPERATOR_ACCOUNTS names the same operator twice');
  for (const a of accounts) if (a.password.length < 12) liveOnly(`operator ${a.name} has a password shorter than 12 characters`);

  let displays = [];
  try {
    displays = parseManagedDisplays(env.MANAGED_DISPLAYS);
  } catch (err) {
    errors.push(err.message);
  }
  if (live && !displays.some((d) => d.audience === 'live')) {
    warnings.push('MANAGED_DISPLAYS lists no live screens: delivery to billboards can not be measured');
  }

  // The approved camera: the relay binds counts to venue.telemetry.sourceFingerprint for this camera id.
  const telemetry = venue.telemetry || {};
  const cameraId = env.CROWD_CAMERA_ID || telemetry.cameraId;
  if (telemetry.sourceFingerprint && cameraId !== telemetry.cameraId) {
    errors.push(`CROWD_CAMERA_ID ${cameraId} is not the camera the venue approved (${telemetry.cameraId})`);
  }
  if (!telemetry.sourceFingerprint) warnings.push(`camera ${cameraId} has no approved sourceFingerprint: crowd counts will show as Unverified`);
  if (cameras) {
    const cam = cameras.find((c) => c.camera_id === cameraId);
    if (!cam) errors.push(`CrowdVision has no camera ${cameraId}`);
    else if (telemetry.sourceFingerprint && cam.source_fingerprint !== telemetry.sourceFingerprint) {
      errors.push(`CrowdVision camera ${cameraId} is source ${cam.source_fingerprint}, not the approved ${telemetry.sourceFingerprint}`);
    } else if (cam.state !== 'streaming') warnings.push(`CrowdVision camera ${cameraId} is ${cam.state}`);
  } else if (telemetry.sourceFingerprint) {
    warnings.push('CrowdVision was not checked: pass --crowdvision to confirm the approved camera is the one running');
  }

  // What each hazard tells people to do once they move, for the safety owner to read and sign.
  const routes = HAZARDS.map((hazard) => {
    const { evacuate } = buildPhaseMessages(venue, hazard);
    return {
      hazard,
      headline: evacuate.headline,
      destination: evacuate.assemblyPoint?.name || 'none: follow staff',
      stepFree: evacuate.assemblyPoint ? Boolean(evacuate.assemblyPoint.accessible) : null,
      stepFreeAlternative: evacuate.accessibleAlternative?.name || null,
    };
  });

  return {
    ok: errors.length === 0,
    live,
    venue: { id: venue.id, name: venue.name, revision: venue.revision, isExample: Boolean(venue.isExample) },
    operators: accounts.map((a) => a.name),
    screens: displays,
    camera: { cameraId, sourceFingerprint: telemetry.sourceFingerprint || null, coverage: telemetry.coverage || null },
    routes,
    errors,
    warnings,
  };
}

module.exports = { checkDeployment, liveProblems };
