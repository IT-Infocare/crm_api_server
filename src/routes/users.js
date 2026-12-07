const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, insertRows, sendUpdateFailure } = require('../utils/dbUpdate');
const { isUUID, isMockFallbackEnabled } = require('../utils/normalize');
const { hashPassword } = require('../utils/password');
const { MIN_PASSWORD_LENGTH } = require('../utils/passwordReset');

const USER_SELECT = 'id, username, name, email, role, branch, branches, phone, created_at';

function stripPassword(user) {
  if (!user) return user;
  const { password, ...rest } = user;
  return rest;
}

// GET /api/users - List users
router.get('/', async (req, res) => {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('users').select(USER_SELECT);
      if (!error) return res.json({ success: true, data: (data || []).map(stripPassword) });
      console.error('[Supabase Users List Error]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load users' });
      }
    } catch (err) {
      console.error('[Supabase Users List Error]:', err);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load users' });
      }
    }
  }

  return res.json({ success: true, data: (store.users || []).map(stripPassword) });
});

// POST /api/users - Create user
router.post('/', async (req, res) => {
  const payload = req.body || {};
  if (typeof payload.password !== 'string' || payload.password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({
      success: false,
      message: `Password is required and must be at least ${MIN_PASSWORD_LENGTH} characters`,
    });
  }

  const userId = isUUID(payload.id) ? payload.id : randomUUID();
  const newUser = {
    id: userId,
    username: payload.username || payload.email || `user_${Date.now()}`,
    name: payload.name || payload.username || 'New User',
    email: payload.email || `${payload.username || 'user'}@infocare.ae`,
    password: hashPassword(payload.password),
    role: payload.role || 'Sales Representative',
    branch: payload.branch || 'Dubai',
    branches: Array.isArray(payload.branches)
      ? payload.branches.map(String)
      : (payload.branch ? String(payload.branch).split(',').map((b) => b.trim()).filter(Boolean) : []),
    phone: payload.phone || '',
    created_at: new Date().toISOString(),
  };

  if (supabase) {
    const { data, error } = await insertRows(supabase, 'users', newUser, { select: USER_SELECT });
    if (!error && data && data[0]) {
      console.log('[Supabase User Created Successfully]:', data[0].id);
      return res.status(201).json({ success: true, message: 'User created successfully in database', data: stripPassword(data[0]) });
    }
    console.error('[Supabase User Insert Error]:', error && error.code, error && error.message);
    if (!isMockFallbackEnabled()) {
      if (error && error.code === '23505') {
        return res.status(409).json({ success: false, message: 'A user with this username or email already exists' });
      }
      return res.status(500).json({ success: false, message: `Failed to create user: ${(error && error.message) || 'Database error'}` });
    }
  }

  if (!store.users) store.users = [];
  store.users.unshift(newUser);
  return res.status(201).json({ success: true, message: 'User created successfully', data: stripPassword(newUser) });
});

// PUT /api/users/:id - Update user
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const payload = { ...(req.body || {}) };

  if (payload.password !== undefined) {
    if (payload.password === '' || payload.password === null) {
      delete payload.password;
    } else if (typeof payload.password !== 'string' || payload.password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      });
    } else {
      payload.password = hashPassword(payload.password);
    }
  }

  if (supabase) {
    const result = await updateRow(supabase, 'users', id, payload, { select: USER_SELECT });
    if (result.data) return res.json({ success: true, message: 'User updated successfully', data: stripPassword(result.data) });
    return sendUpdateFailure(res, 'User', result);
  }

  const index = (store.users || []).findIndex((u) => u.id === id);
  if (index !== -1) {
    store.users[index] = { ...store.users[index], ...payload };
    return res.json({ success: true, message: 'User updated successfully', data: stripPassword(store.users[index]) });
  }
  return res.status(404).json({ success: false, message: 'User not found' });
});

// DELETE /api/users/:id - Delete user
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    const { data, error } = await supabase.from('users').delete().eq('id', id).select('id');
    if (error) {
      console.error('[Supabase User Delete Error]:', error.code, error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete user' });
    }
    if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true, message: 'User deleted successfully' });
  }

  const index = (store.users || []).findIndex((u) => u.id === id);
  if (index !== -1) {
    store.users.splice(index, 1);
    return res.json({ success: true, message: 'User deleted successfully' });
  }
  return res.status(404).json({ success: false, message: 'User not found' });
});

module.exports = router;
