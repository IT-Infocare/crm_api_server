const express = require('express');
const router = express.Router();

const { supabase } = require('../config/db');
const mailer = require('../utils/mailer');
const {
  generateCode, verifyCode, createLimiter, escapeLike, secret, MIN_PASSWORD_LENGTH,
} = require('../utils/passwordReset');
const { hashPassword, verifyPassword, isHashed } = require('../utils/password');
const jwt = require('../utils/jwt');
const { normalizeRole } = require('../middleware/auth');

const loginLimiter = createLimiter(10);
const changeLimiter = createLimiter(5);
const forgotLimiter = createLimiter(3);
const resetLimiter = createLimiter(5);

async function findUser(identifier) {
  const id = String(identifier || '').trim();
  if (!id || !supabase) return null;
  const column = id.includes('@') ? 'email' : 'username';
  const { data, error } = await supabase.from('users').select('*').ilike(column, escapeLike(id)).limit(1);
  if (error) {
    console.error('[Auth] Supabase users lookup error:', error.code, error.message);
    return null;
  }
  if (!data || data.length === 0) return null;
  return data[0];
}

async function savePassword(user, newPassword) {
  const hashed = hashPassword(newPassword);
  const { data, error } = await supabase.from('users').update({ password: hashed }).eq('id', user.id).select('id');
  return !error && Array.isArray(data) && data.length > 0;
}

function checkNewPassword(newPassword, storedPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    return `New password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (verifyPassword(storedPassword, newPassword)) return 'New password must be different from the current one';
  return null;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username || '',
    name: user.name || '',
    email: user.email || '',
    role: user.role || '',
    branch: user.branch || '',
  };
}

function issue(user) {
  const { token, expiresIn } = jwt.sign({ sub: String(user.id), role: normalizeRole(user.role), branch: user.branch || null });
  return { token, expires_in: expiresIn };
}

// POST /api/auth/login  { username|email, password }
router.post('/login', async (req, res) => {
  const { email, username, password } = req.body || {};
  const loginInput = String(username || email || '').trim();

  if (!loginInput || !password || typeof password !== 'string') {
    return res.status(400).json({ success: false, message: 'Username/Email and password are required' });
  }
  const key = loginInput.toLowerCase();
  if (!loginLimiter.allow(key)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
  }
  if (!supabase) return res.status(503).json({ success: false, message: 'Login is unavailable right now' });

  const user = await findUser(loginInput);
  if (!user || !verifyPassword(user.password, password)) {
    return res.status(401).json({ success: false, message: 'Invalid username or password' });
  }

  // Transparently upgrade legacy plaintext password to scrypt hash on login.
  if (!isHashed(user.password)) {
    try {
      await savePassword(user, password);
    } catch (err) {
      console.warn('[Auth] Password rehash upgrade skipped:', err.message);
    }
  }

  loginLimiter.clear(key);
  return res.json({
    success: true,
    message: 'Login successful',
    data: { ...issue(user), user: publicUser(user) },
  });
});

// POST /api/auth/change-password  { username|email, current_password, new_password }
router.post('/change-password', async (req, res) => {
  const { username, email, current_password, new_password } = req.body || {};
  const identifier = (username || email || '').trim();
  if (!identifier || !current_password || !new_password) {
    return res.status(400).json({ success: false, message: 'Username, current password and new password are required' });
  }
  if (!supabase) return res.status(503).json({ success: false, message: 'Password change is unavailable right now' });

  const key = identifier.toLowerCase();
  if (!changeLimiter.allow(key)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
  }

  const user = await findUser(identifier);
  // Only the real current password is accepted here (no shared/default passwords).
  if (!user || !verifyPassword(user.password, current_password)) {
    return res.status(401).json({ success: false, message: 'Current password is incorrect' });
  }
  const problem = checkNewPassword(new_password, user.password);
  if (problem) return res.status(400).json({ success: false, message: problem });

  if (!(await savePassword(user, new_password))) {
    return res.status(500).json({ success: false, message: 'Could not update the password' });
  }
  changeLimiter.clear(key);
  return res.json({ success: true, message: 'Password changed' });
});

// POST /api/auth/forgot-password  { username|email }
// Always answers the same way so it cannot be used to discover accounts.
router.post('/forgot-password', async (req, res) => {
  const { username, email } = req.body || {};
  const identifier = (username || email || '').trim();
  if (!identifier) {
    return res.status(400).json({ success: false, message: 'Enter your username or email' });
  }
  if (!supabase || !secret()) {
    return res.status(503).json({ success: false, message: 'Password reset is unavailable right now' });
  }
  if (!forgotLimiter.allow(identifier.toLowerCase())) {
    return res.status(429).json({ success: false, message: 'Too many requests. Try again in 15 minutes.' });
  }

  const delivery = mailer.isConfigured() ? 'email' : 'admin';
  const user = await findUser(identifier);
  if (user && user.password) {
    const code = generateCode(user);
    try {
      if (delivery === 'email' && user.email) {
        await mailer.sendResetCode(user.email, user.name, code);
      } else if (delivery === 'admin') {
        // Email is not set up: the administrator reads the code from the server log.
        console.log(`[Password reset] code for "${user.username}": ${code} (valid 15-30 minutes)`);
      }
    } catch (err) {
      console.error('[Password reset] could not send email:', err.message);
    }
  }
  return res.json({ success: true, data: { delivery } });
});

// POST /api/auth/reset-password  { username|email, code, new_password }
router.post('/reset-password', async (req, res) => {
  const { username, email, code, new_password } = req.body || {};
  const identifier = (username || email || '').trim();
  if (!identifier || !code || !new_password) {
    return res.status(400).json({ success: false, message: 'Username, reset code and new password are required' });
  }
  if (!supabase || !secret()) {
    return res.status(503).json({ success: false, message: 'Password reset is unavailable right now' });
  }
  const key = identifier.toLowerCase();
  if (!resetLimiter.allow(key)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Request a new code in 15 minutes.' });
  }

  const user = await findUser(identifier);
  if (!user || !user.password || !verifyCode(user, code)) {
    return res.status(400).json({ success: false, message: 'Invalid or expired reset code' });
  }
  const problem = checkNewPassword(new_password, user.password);
  if (problem) return res.status(400).json({ success: false, message: problem });

  if (!(await savePassword(user, new_password))) {
    return res.status(500).json({ success: false, message: 'Could not update the password' });
  }
  resetLimiter.clear(key);
  return res.json({ success: true, message: 'Password reset' });
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  return res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/auth/me (requires token)
router.get('/me', async (req, res) => {
  if (supabase) {
    const { data } = await supabase.from('users').select('*').eq('id', req.user.id).limit(1);
    if (data && data[0]) return res.json({ success: true, data: publicUser(data[0]) });
  }
  return res.status(401).json({ success: false, message: 'Invalid or expired token' });
});

// POST /api/auth/refresh (requires a still-valid token; re-reads role/branch from the DB)
router.post('/refresh', async (req, res) => {
  if (!supabase) return res.status(503).json({ success: false, message: 'Unavailable' });
  const { data } = await supabase.from('users').select('*').eq('id', req.user.id).limit(1);
  if (!data || !data[0]) return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  return res.json({ success: true, data: { ...issue(data[0]), user: publicUser(data[0]) } });
});

module.exports = router;
