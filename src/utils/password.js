// Zero-dependency password hashing using Node's built-in crypto.scrypt.
// Format: scrypt$<hex-salt>$<hex-derived-key>
// Transparently verifies legacy plaintext passwords so existing accounts can log in
// and upgrade on next login/password change.
const crypto = require('crypto');

const PREFIX = 'scrypt$';
const KEY_LEN = 64;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

function isHashed(stored) {
  return typeof stored === 'string' && stored.startsWith(PREFIX);
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, KEY_LEN, SCRYPT_OPTS).toString('hex');
  return `${PREFIX}${salt}$${derived}`;
}

function verifyPassword(stored, given) {
  if (typeof stored !== 'string' || typeof given !== 'string' || !stored) return false;
  if (isHashed(stored)) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, keyHex] = parts;
    try {
      const expected = Buffer.from(keyHex, 'hex');
      if (expected.length !== KEY_LEN) return false;
      const actual = crypto.scryptSync(given, salt, KEY_LEN, SCRYPT_OPTS);
      return crypto.timingSafeEqual(actual, expected);
    } catch (_) {
      return false;
    }
  }
  // Legacy plaintext comparison in constant time.
  const a = crypto.createHash('sha256').update(stored).digest();
  const b = crypto.createHash('sha256').update(given).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = { hashPassword, verifyPassword, isHashed };
