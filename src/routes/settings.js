const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { isMockFallbackEnabled } = require('../utils/normalize');

// GET /api/settings
router.get('/', (req, res) => {
  return res.json({ success: true, data: store.settings });
});

// PUT /api/settings
router.put('/', (req, res) => {
  store.settings = { ...store.settings, ...(req.body || {}) };
  return res.json({ success: true, message: 'Settings updated', data: store.settings });
});

// GET /api/settings/users - List CRM users
// Note: /api/settings/branches is handled by branchRoutes mounted in src/app.js.
router.get('/users', async (req, res) => {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('users')
        .select('id, username, name, email, role, branch, phone, created_at');
      if (!error) return res.json({ success: true, data: data || [] });
      console.error('[Supabase Settings Users Error]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load users' });
      }
    } catch (e) {
      console.error('[Supabase Settings Users Error]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load users' });
      }
    }
  }
  return res.json({
    success: true,
    data: (store.users || []).map(({ password, ...rest }) => rest),
  });
});

module.exports = router;
