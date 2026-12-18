const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, insertRows, sendUpdateFailure } = require('../utils/dbUpdate');
const { isUUID, sanitizePostgrestValue, isMockFallbackEnabled } = require('../utils/normalize');
const {
  sameBranch, branchFilterValues, resolveScopedWriteBranch, resolveScopedReadBranch, cleanDisplayBranch,
} = require('../utils/branchScope');

const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

// Enforce branch scoping for branch_sales.
router.use((req, res, next) => {
  if (!isBranchSales(req)) return next();
  if (!req.user.branch) return res.status(403).json({ success: false, message: 'No branch assigned to your account' });
  if (req.method === 'GET' && req.path === '/') {
    req.query.branch = resolveScopedReadBranch(req.user.branch, req.query.branch);
  }
  const writesCustomer = (req.method === 'POST' && req.path === '/') || (req.method === 'PUT' && /^\/[^/]+$/.test(req.path));
  if (writesCustomer && req.body && typeof req.body === 'object') {
    req.body.branch = resolveScopedWriteBranch(req.user.branch, req.body.branch);
  }
  next();
});

router.param('id', async (req, res, next, id) => {
  if (!isBranchSales(req) || !supabase || !isUUID(id)) return next();
  const { data } = await supabase.from('customers').select('branch').eq('id', id).maybeSingle();
  if (data && data.branch && !sameBranch(data.branch, req.user.branch)) {
    return res.status(404).json({ success: false, message: 'Customer not found' });
  }
  next();
});

// GET /api/customers - List customers
router.get('/', async (req, res) => {
  const { search, branch, page, limit } = req.query;

  if (supabase) {
    try {
      let query = supabase.from('customers').select('*').order('created_at', { ascending: false });
      if (search) {
        const safeQ = sanitizePostgrestValue(search);
        if (safeQ) query = query.or(`name.ilike.%${safeQ}%,company_name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%,email.ilike.%${safeQ}%`);
      }
      const branchFilters = branchFilterValues(branch);
      if (branchFilters) {
        if (branchFilters.length > 1) query = query.in('branch', branchFilters);
        else query = query.eq('branch', branchFilters[0]);
      }
      if (page || limit) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        query = query.range((pageNum - 1) * limitNum, pageNum * limitNum - 1);
      }
      const { data, error } = await query;
      if (!error) {
        const cleaned = (data || []).map((c) =>
          String(c.branch || '').includes(',') ? { ...c, branch: cleanDisplayBranch(c.branch, c.branch_id) } : c
        );
        return res.json({ success: true, data: cleaned });
      }
      console.error('Supabase customer query error:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load customers' });
      }
    } catch (e) {
      console.error('Supabase customer query error:', e);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load customers' });
      }
    }
  }

  let list = [...store.customers];
  if (search) {
    const q = search.toLowerCase();
    list = list.filter((c) => (c.name || '').toLowerCase().includes(q) || (c.company_name && c.company_name.toLowerCase().includes(q)));
  }
  if (branch && branch !== 'All') {
    list = list.filter((c) => sameBranch(c.branch, branch));
  }
  return res.json({ success: true, data: list });
});

// GET /api/customers/:id - Customer details
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Customer not found' });
    const { data, error } = await supabase.from('customers').select('*').eq('id', id).maybeSingle();
    if (error) {
      console.error('[Supabase Customer Detail Error]:', error.message);
      if (!isMockFallbackEnabled()) return res.status(500).json({ success: false, message: 'Failed to load customer' });
    } else if (data) {
      return res.json({ success: true, data });
    } else if (!isMockFallbackEnabled()) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }
  }
  const cust = store.customers.find((c) => c.id === id);
  if (!cust) return res.status(404).json({ success: false, message: 'Customer not found' });
  return res.json({ success: true, data: cust });
});

// POST /api/customers - Create customer
router.post('/', async (req, res) => {
  const payload = req.body || {};
  const custId = isUUID(payload.id) ? payload.id : randomUUID();

  const newCustomer = {
    id: custId,
    name: payload.name || payload.contact_name || 'New Customer',
    company_name: payload.company_name || '',
    email: payload.email || '',
    phone: payload.phone || '',
    whatsapp_number: payload.whatsapp_number || payload.phone || '',
    branch: payload.branch || 'Dubai',
    emirate: payload.emirate || 'Dubai',
    address: payload.address || '',
    designation: payload.designation || '',
    contact_number_2: payload.contact_number_2 || '',
    contact_name_2: payload.contact_name_2 || '',
    designation_2: payload.designation_2 || '',
    mobile_number_2: payload.mobile_number_2 || '',
    remarks: payload.remarks || '',
    industry_id: isUUID(payload.industry_id) ? payload.industry_id : null,
    total_revenue: parseFloat(payload.total_revenue) || 0,
    total_deals: parseInt(payload.total_deals, 10) || 0,
    created_at: payload.created_at || new Date().toISOString(),
  };

  if (supabase) {
    const { data, error } = await insertRows(supabase, 'customers', newCustomer);
    if (!error && data && data[0]) {
      console.log('[Supabase Customer Inserted Successfully]:', data[0].id);
      return res.status(201).json({ success: true, message: 'Customer created successfully', data: data[0] });
    }
    console.error('[Supabase Customer Insert Error]:', error && error.code, error && error.message);
    if (!isMockFallbackEnabled()) {
      return res.status(500).json({ success: false, message: `Failed to create customer: ${(error && error.message) || 'Database error'}` });
    }
  }

  store.customers.unshift(newCustomer);
  return res.status(201).json({ success: true, message: 'Customer created successfully', data: newCustomer });
});

// PUT /api/customers/:id - Update customer
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};

  if (supabase) {
    const result = await updateRow(supabase, 'customers', id, payload);
    if (result.data) return res.json({ success: true, message: 'Customer updated successfully', data: result.data });
    return sendUpdateFailure(res, 'Customer', result);
  }

  const index = store.customers.findIndex((c) => c.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Customer not found' });
  store.customers[index] = { ...store.customers[index], ...payload };
  return res.json({ success: true, message: 'Customer updated successfully', data: store.customers[index] });
});

// DELETE /api/customers/:id - Delete customer
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Customer not found' });
    const { data, error } = await supabase.from('customers').delete().eq('id', id).select('id');
    if (error) {
      console.error('[Supabase Customer Delete Error]:', error.code, error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete customer' });
    }
    if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'Customer not found' });
    return res.json({ success: true, message: 'Customer deleted successfully' });
  }

  const index = store.customers.findIndex((c) => c.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Customer not found' });
  store.customers.splice(index, 1);
  return res.json({ success: true, message: 'Customer deleted successfully' });
});

module.exports = router;
