const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { requireRole } = require('../middleware/auth');

const DEFAULT_DESIGNATIONS = [
  'Accountant', 'CEO', 'Director', 'Engineer', 'General Manager',
  'Manager', 'Managing Director', 'Owner', 'Procurement Officer', 'Purchase Manager',
];

if (!store.designations) {
  store.designations = DEFAULT_DESIGNATIONS.map((name) => ({
    id: randomUUID(),
    name,
    is_active: true,
    created_at: new Date().toISOString(),
  }));
}

const clean = (payload) => {
  const out = {};
  if (payload.name !== undefined) out.name = String(payload.name).trim();
  if (payload.is_active !== undefined) out.is_active = payload.is_active !== false;
  return out;
};

const fail = (res, error, fallback) => {
  if (error && error.code === '23505') {
    return res.status(409).json({ success: false, message: 'A designation with this name already exists' });
  }
  return res.status(400).json({ success: false, message: (error && error.message) || fallback });
};

const canCreate = requireRole('admin', 'management', 'branch_sales', 'kerala_back_office');
const adminMgmt = requireRole('admin', 'management');

// GET /api/designations
router.get('/', async (req, res) => {
  if (supabase) {
    const { data, error } = await supabase
      .from('designations')
      .select('*')
      .order('name', { ascending: true });
    if (!error) return res.json({ success: true, data: data || [] });
    console.error('[Supabase Designations List Error]:', error.message);
    if (process.env.ENABLE_MOCK_FALLBACK !== 'true') {
      return res.status(500).json({ success: false, message: error.message || 'Failed to load designations' });
    }
  }
  const sorted = [...store.designations].sort((a, b) => a.name.localeCompare(b.name));
  return res.json({ success: true, data: sorted });
});

// POST /api/designations
router.post('/', canCreate, async (req, res) => {
  const row = clean(req.body || {});
  if (!row.name) {
    return res.status(400).json({ success: false, message: 'Designation name is required' });
  }
  if (row.is_active === undefined) row.is_active = true;

  if (supabase) {
    const { data, error } = await supabase.from('designations').insert([row]).select().single();
    if (error) return fail(res, error, 'Failed to create designation');
    return res.status(201).json({ success: true, message: 'Designation created successfully', data });
  }

  if (store.designations.some((d) => d.name.toLowerCase() === row.name.toLowerCase())) {
    return res.status(409).json({ success: false, message: 'A designation with this name already exists' });
  }
  const created = { id: randomUUID(), ...row, created_at: new Date().toISOString() };
  store.designations.push(created);
  return res.status(201).json({ success: true, message: 'Designation created successfully', data: created });
});

// PUT /api/designations/:id
router.put('/:id', adminMgmt, async (req, res) => {
  const { id } = req.params;
  const row = clean(req.body || {});
  if (row.name === '') {
    return res.status(400).json({ success: false, message: 'Designation name is required' });
  }

  if (supabase) {
    const { data, error } = await supabase
      .from('designations')
      .update({ ...row, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) return fail(res, error, 'Failed to update designation');
    if (!data) return res.status(404).json({ success: false, message: 'Designation not found' });
    return res.json({ success: true, message: 'Designation updated successfully', data });
  }

  const idx = store.designations.findIndex((d) => d.id === id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Designation not found' });
  if (
    row.name &&
    store.designations.some((d, i) => i !== idx && d.name.toLowerCase() === row.name.toLowerCase())
  ) {
    return res.status(409).json({ success: false, message: 'A designation with this name already exists' });
  }
  store.designations[idx] = { ...store.designations[idx], ...row };
  return res.json({ success: true, message: 'Designation updated successfully', data: store.designations[idx] });
});

// DELETE /api/designations/:id
router.delete('/:id', adminMgmt, async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    const { error } = await supabase.from('designations').delete().eq('id', id);
    if (error) return fail(res, error, 'Failed to delete designation');
    return res.json({ success: true, message: 'Designation deleted successfully' });
  }

  store.designations = store.designations.filter((d) => d.id !== id);
  return res.json({ success: true, message: 'Designation deleted successfully' });
});

module.exports = router;
