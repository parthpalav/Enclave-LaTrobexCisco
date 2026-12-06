const crypto = require('crypto');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

/**
 * Signed, stateless operator tokens. The secret lives only in server memory
 * or the CROWDSHIELD_SECRET env var, so tokens survive restarts only when it is set.
 */
function createAuth({ secret, operatorPassword, telemetryKey, now = Date.now }) {
  if (!secret || !operatorPassword) {
    throw new Error('createAuth needs a secret and an operator password');
  }

  const sign = (body) => b64(crypto.createHmac('sha256', secret).update(body).digest());

  function issue(claims) {
    const body = b64(JSON.stringify({ ...claims, exp: now() + TOKEN_TTL_MS }));
    return `${body}.${sign(body)}`;
  }

  function verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    if (!sig || !safeEqual(sig, sign(body))) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return typeof claims.exp === 'number' && claims.exp > now() ? claims : null;
    } catch {
      return null;
    }
  }

  function login(password, operatorName, venueId) {
    if (typeof password !== 'string' || !safeEqual(password, operatorPassword)) return null;
    const name = typeof operatorName === 'string' && operatorName.trim() ? operatorName.trim().slice(0, 60) : 'operator';
    return issue({ role: 'operator', name, venueId });
  }

  const checkTelemetryKey = (key) => Boolean(telemetryKey) && typeof key === 'string' && safeEqual(key, telemetryKey);

  return { issue, verify, login, checkTelemetryKey };
}

module.exports = { createAuth };
