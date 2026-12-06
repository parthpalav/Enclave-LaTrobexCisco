const crypto = require('crypto');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

/** Parses OPERATOR_ACCOUNTS ("alice:pw1,bob:pw2") into named accounts. */
function parseAccounts(value) {
  if (!value) return [];
  return value.split(',').map((pair) => {
    const i = pair.indexOf(':');
    const name = pair.slice(0, i).trim();
    const password = pair.slice(i + 1);
    if (i < 1 || !name || !password) throw new Error('OPERATOR_ACCOUNTS must look like name:password,name:password');
    return { name, password };
  });
}

/**
 * Signed operator tokens. The secret lives only in server memory or the
 * CROWDSHIELD_SECRET env var, so tokens survive restarts only when it is set.
 *
 * With named accounts each operator signs in as themselves. With only the
 * shared password the name is self-chosen, and tokens say so (shared: true).
 */
function createAuth({ secret, operatorPassword, accounts = [], telemetryKey, now = Date.now }) {
  if (!secret || (!operatorPassword && !accounts.length)) {
    throw new Error('createAuth needs a secret and an operator password or accounts');
  }

  const sign = (body) => b64(crypto.createHmac('sha256', secret).update(body).digest());
  // shortcut: revocations are kept in memory, so a restart forgets them; tokens still expire after TOKEN_TTL_MS.
  const revoked = new Map(); // jti -> exp

  function issue(claims) {
    const body = b64(JSON.stringify({ ...claims, jti: crypto.randomUUID(), exp: now() + TOKEN_TTL_MS }));
    return `${body}.${sign(body)}`;
  }

  function verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    if (!sig || !safeEqual(sig, sign(body))) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (typeof claims.exp !== 'number' || claims.exp <= now()) return null;
      return revoked.has(claims.jti) ? null : claims;
    } catch {
      return null;
    }
  }

  function revoke(token) {
    const claims = verify(token);
    if (!claims) return null;
    for (const [jti, exp] of revoked) if (exp <= now()) revoked.delete(jti);
    revoked.set(claims.jti, claims.exp);
    return claims;
  }

  function login(password, operatorName, venueId) {
    if (typeof password !== 'string') return null;
    const requested = typeof operatorName === 'string' ? operatorName.trim().slice(0, 60) : '';
    if (accounts.length) {
      const account = accounts.find((a) => a.name.toLowerCase() === requested.toLowerCase());
      // Compare against a dummy when the name is unknown so timing does not reveal valid names.
      if (!safeEqual(password, account ? account.password : crypto.randomUUID()) || !account) return null;
      return issue({ role: 'operator', name: account.name, shared: false, venueId });
    }
    if (!safeEqual(password, operatorPassword)) return null;
    return issue({ role: 'operator', name: requested || 'operator', shared: true, venueId });
  }

  const checkTelemetryKey = (key) => Boolean(telemetryKey) && typeof key === 'string' && safeEqual(key, telemetryKey);

  return { issue, verify, revoke, login, checkTelemetryKey };
}

module.exports = { createAuth, parseAccounts };
