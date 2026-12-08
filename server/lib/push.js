const fs = require('fs');
const webpush = require('web-push');

const MAX_SUBSCRIPTIONS = 20_000;
const TTL_SECONDS = 15 * 60; // an alert still queued after this is more likely to mislead than help
// The relay POSTs to whatever endpoint a phone gives it, so only the browsers' own push services are accepted.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
const B64URL = /^[A-Za-z0-9_-]{16,200}={0,2}$/;

/** Returns the endpoint, keys and audience to store, or null if the subscription is not one a browser would make. */
function validSubscription(body) {
  const { subscription, audience } = body || {};
  if (!['live', 'drill'].includes(audience) || !subscription || typeof subscription.endpoint !== 'string') return null;
  if (subscription.endpoint.length > 1000) return null;
  let url;
  try {
    url = new URL(subscription.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  const { p256dh, auth } = subscription.keys || {};
  if (!B64URL.test(p256dh) || !B64URL.test(auth)) return null;
  return { endpoint: url.href, keys: { p256dh, auth }, audience };
}

/** What a phone shows on its lock screen. Wording is the incident's frozen venue text, nothing else. */
function payloadFor(incident) {
  const m = incident.message || {};
  const drill = incident.mode === 'drill';
  const cleared = incident.state !== 'active';
  return {
    incidentId: incident.id,
    revision: incident.revision,
    mode: incident.mode,
    cleared,
    title: `${drill ? 'DRILL: ' : ''}${m.title || 'Emergency alert'}`,
    body: [m.headline, m.assemblyPoint ? `Go to: ${m.assemblyPoint.name}` : null].filter(Boolean).join('\n'),
    url: `/display${drill ? '?audience=drill' : ''}`,
  };
}

/**
 * Web push to attendee phones that opted in, so an alert reaches a phone with the page closed.
 * Subscriptions are saved (temp file, fsync, rename) and pruned when the push service says they are gone.
 * Disabled unless VAPID keys are set. send is injectable for tests.
 */
function createPush({ file, publicKey, privateKey, subject, logger, send = webpush.sendNotification }) {
  if (!publicKey || !privateKey || !subject) return null;
  webpush.setVapidDetails(subject, publicKey, privateKey); // throws now on a bad key or subject, not at the first alert
  const vapidDetails = { subject, publicKey, privateKey };
  let subs = load();

  function load() {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw new Error(`Cannot read push subscriptions ${file}: ${err.message}`);
    }
  }

  function save(next) {
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    subs = next;
  }

  /** Adds or updates one phone. Returns false when the list is full. Throws if it could not be saved. */
  function subscribe({ endpoint, keys, audience }) {
    if (!subs[endpoint] && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) return false;
    save({ ...subs, [endpoint]: { keys, audience, since: subs[endpoint]?.since || new Date().toISOString() } });
    return true;
  }

  function unsubscribe(endpoint) {
    if (!subs[endpoint]) return false;
    const { [endpoint]: _gone, ...rest } = subs;
    save(rest);
    return true;
  }

  function counts() {
    const c = { live: 0, drill: 0 };
    for (const s of Object.values(subs)) c[s.audience] += 1;
    return c;
  }

  /** Sends one incident revision to every phone on its audience. Never throws; resolves to what happened. */
  async function notify(incident) {
    const payload = JSON.stringify(payloadFor(incident));
    // The topic makes the push service replace a still-queued earlier revision instead of delivering both.
    const options = { vapidDetails, TTL: TTL_SECONDS, urgency: 'high', topic: incident.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 32) };
    const targets = Object.entries(subs).filter(([, s]) => s.audience === incident.mode);
    const result = { incidentId: incident.id, revision: incident.revision, sent: targets.length, accepted: 0, gone: 0, failed: 0 };
    const gone = [];
    await Promise.all(
      targets.map(async ([endpoint, s]) => {
        try {
          await send({ endpoint, keys: s.keys }, payload, options);
          result.accepted += 1;
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) gone.push(endpoint);
          else result.failed += 1;
        }
      }),
    );
    if (gone.length) {
      result.gone = gone.length;
      const next = { ...subs };
      for (const e of gone) delete next[e];
      try {
        save(next);
      } catch (err) {
        logger.alert('Expired push subscriptions not removed', err.message);
      }
    }
    return result;
  }

  return { publicKey, subscribe, unsubscribe, counts, notify };
}

module.exports = { createPush, validSubscription, payloadFor, MAX_SUBSCRIPTIONS };
