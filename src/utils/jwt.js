// Minimal HS256 JWT (no extra dependency). Secret comes from JWT_SECRET only.
const crypto = require('crypto');

const DEFAULT_EXPIRES_IN = 8 * 60 * 60; // seconds; override with JWT_EXPIRES_IN

function getSecret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 16) {
    throw new Error('JWT_SECRET is missing or too short (min 16 chars, use 32+ random chars)');
  }
  return s;
}

function expiresIn() {
  const n = parseInt(process.env.JWT_EXPIRES_IN, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EXPIRES_IN;
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const hmac = (data) => crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');

function sign(claims) {
  const now = Math.floor(Date.now() / 1000);
  const exp = expiresIn();
  const body = { ...claims, iat: now, exp: now + exp };
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const data = `${head}.${b64(body)}`;
  return { token: `${data}.${hmac(data)}`, expiresIn: exp };
}

/** Returns the payload or null when invalid/expired. Throws only if JWT_SECRET is unset. */
function verify(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = hmac(`${h}.${p}`);
  const a = Buffer.from(s);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'HS256') return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

module.exports = { sign, verify, getSecret };
