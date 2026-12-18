const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, sendUpdateFailure } = require('../utils/dbUpdate');
const {
  isUUID, getBranches, resolveBranchId, branchNameFor, isMockFallbackEnabled,
} = require('../utils/normalize');
const { sameBranch, resolveScopedWriteBranch, resolveScopedReadBranch } = require('../utils/branchScope');
const { requireRole } = require('../middleware/auth');

const BUCKET = process.env.ATTACHMENTS_BUCKET || 'attachments';
const QUOTE_STATUSES = ['draft', 'pending_approval', 'approved', 'sent', 'accepted', 'rejected', 'expired'];
const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

// Enforce branch scoping for branch_sales on list and create/update.
router.use((req, res, next) => {
  if (!isBranchSales(req)) return next();
  if (!req.user.branch) return res.status(403).json({ success: false, message: 'No branch assigned to your account' });
  if (req.method === 'GET' && req.path === '/') {
    req.query.branch = resolveScopedReadBranch(req.user.branch, req.query.branch);
  }
  if (req.method === 'POST' && req.path === '/' && req.body && typeof req.body === 'object') {
    req.body.branch = resolveScopedWriteBranch(req.user.branch, req.body.branch);
    delete req.body.branch_id;
  }
  next();
});

// Hide quotations from other branches (404) for branch_sales on any /:id route.
router.param('id', async (req, res, next, id) => {
  if (!isBranchSales(req) || !supabase || !isUUID(id)) return next();
  const { data } = await supabase.from('quotations').select('branch_id').eq('id', id).maybeSingle();
  if (data && data.branch_id) {
    const bName = await branchNameFor(supabase, data.branch_id);
    if (!sameBranch(bName, req.user.branch)) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }
  }
  next();
});

// Map a Supabase quotations row (real schema) to the shape the apps expect.
function mapQuotation(row, branchById = {}, lines = []) {
  const branch = branchById[row.branch_id];
  const subtotal = Number(row.subtotal_aed ?? 0);
  return {
    id: row.id,
    quotation_number: row.number || '',
    version: row.version || 1,
    status: row.status,
    valid_until: row.valid_until,
    customer_id: row.contact_id || null,
    customer_name: row.customer_name || (row.deals && row.deals.name) || '',
    lead_id: row.deals ? row.deals.lead_id : null,
    deal_id: row.deal_id,
    prepared_by: (row.creator && row.creator.full_name) || '',
    terms: row.terms,
    subtotal,
    vat_amount: Number(row.vat_aed ?? 0),
    total_amount: Number(row.total_aed ?? 0),
    pdf_url: row.pdf_path || null,
    is_ai_draft: !!row.ai_drafted,
    branch: branch ? (branch.short_name || branch.code || branch.name) : '',
    items: lines.map((l) => ({
      id: l.id,
      quotation_id: l.quotation_id,
      product_id: l.product_id,
      product_name: l.description,
      description: l.description,
      quantity: Number(l.qty),
      unit_price: Number(l.unit_price || 0),
      discount: Number(l.discount_pct || 0),
      line_total: Number(l.line_total || 0),
      sort_order: l.sort_order,
    })),
    created_at: row.created_at,
  };
}

function mapLinePayload(quotationId, items) {
  return items.map((item, idx) => {
    const qty = Number(item.quantity ?? item.qty ?? 1) || 1;
    const unitPrice = Number(item.unit_price ?? item.unitPrice ?? 0) || 0;
    const discountPct = Number(item.discount ?? item.discount_pct ?? 0) || 0;
    const computedTotal = qty * unitPrice * (1 - discountPct / 100);
    const row = {
      quotation_id: quotationId,
      description: item.description || item.product_name || item.name || 'Item',
      qty,
      unit_price: unitPrice,
      discount_pct: discountPct,
      line_total: Number(item.line_total ?? computedTotal) || 0,
      sort_order: item.sort_order ?? idx,
    };
    if (isUUID(item.product_id)) row.product_id = item.product_id;
    return row;
  });
}

async function branchIdsFor(branchParam) {
  if (!branchParam || branchParam === 'All') return null;
  const names = String(branchParam).split(',').map((n) => n.trim()).filter(Boolean);
  const all = await getBranches(supabase);
  const ids = [];
  for (const n of names) {
    const lower = n.toLowerCase();
    const hit = all.find((b) => b.id === n || [b.code, b.name, b.city, b.short_name].some((v) => v && v.toLowerCase() === lower));
    if (hit) ids.push(hit.id);
    else {
      const bySame = all.find((b) => sameBranch(b.city || b.name || b.code, n));
      if (bySame) ids.push(bySame.id);
    }
  }
  return ids;
}

function mapClientQuotationPatch(payload) {
  const update = {};
  if (payload.quotation_number !== undefined || payload.number !== undefined) {
    update.number = payload.quotation_number ?? payload.number;
  }
  if (payload.version !== undefined) update.version = parseInt(payload.version, 10) || 1;
  if (payload.status !== undefined) {
    const st = String(payload.status).toLowerCase().replace(/\s+/g, '_');
    if (QUOTE_STATUSES.includes(st)) update.status = st;
  }
  if (payload.valid_until !== undefined) update.valid_until = payload.valid_until;
  if (payload.terms !== undefined) update.terms = payload.terms;
  if (payload.subtotal !== undefined || payload.subtotal_aed !== undefined) {
    update.subtotal_aed = Number(payload.subtotal ?? payload.subtotal_aed) || 0;
  }
  if (payload.vat_amount !== undefined || payload.vat_aed !== undefined) {
    update.vat_aed = Number(payload.vat_amount ?? payload.vat_aed) || 0;
  }
  if (payload.total_amount !== undefined || payload.totalAmount !== undefined || payload.total_aed !== undefined) {
    update.total_aed = Number(payload.total_amount ?? payload.totalAmount ?? payload.total_aed) || 0;
  }
  if (payload.pdf_url !== undefined || payload.pdf_path !== undefined) {
    update.pdf_path = payload.pdf_url ?? payload.pdf_path;
  }
  if (isUUID(payload.customer_id)) update.contact_id = payload.customer_id;
  if (isUUID(payload.deal_id)) update.deal_id = payload.deal_id;
  return update;
}

// GET /api/quotations - List quotations (optionally ?branch=A,B&status=&search=&page=&limit=)
router.get('/', async (req, res) => {
  const { search, status, branch, page, limit } = req.query;
  if (supabase) {
    try {
      const branches = await getBranches(supabase);
      const branchById = Object.fromEntries(branches.map((b) => [b.id, b]));
      let query = supabase.from('quotations').select('*, deals(name, lead_id)').order('created_at', { ascending: false });
      if (status && status !== 'All') query = query.eq('status', status.toLowerCase());
      if (search) query = query.ilike('number', `%${search}%`);
      const ids = await branchIdsFor(branch);
      if (ids) {
        if (ids.length === 0) return res.json({ success: true, data: [] });
        query = query.in('branch_id', ids);
      }
      if (page || limit) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        query = query.range((pageNum - 1) * limitNum, pageNum * limitNum - 1);
      }
      const { data, error } = await query;
      if (error) {
        console.error('[Supabase quotation query error]:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to load quotations', details: error.message });
      }
      return res.json({ success: true, data: (data || []).map((r) => mapQuotation(r, branchById)) });
    } catch (e) {
      console.error('[Supabase quotation query error]:', e.message);
      return res.status(500).json({ success: false, message: 'Failed to load quotations', details: e.message });
    }
  }

  let list = [...store.quotations];
  if (search) {
    const q = search.toLowerCase();
    list = list.filter((qItem) =>
      (qItem.quotation_number && qItem.quotation_number.toLowerCase().includes(q)) ||
      (qItem.customer_name && qItem.customer_name.toLowerCase().includes(q))
    );
  }
  if (status && status !== 'All') {
    list = list.filter((qItem) => (qItem.status || '').toLowerCase() === status.toLowerCase());
  }
  return res.json({ success: true, data: list });
});

// GET /api/quotations/:id - Quotation details
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Quotation not found' });
    try {
      const branches = await getBranches(supabase);
      const branchById = Object.fromEntries(branches.map((b) => [b.id, b]));
      const { data, error } = await supabase.from('quotations').select('*, deals(name, lead_id)').eq('id', id).maybeSingle();
      if (error) return res.status(500).json({ success: false, message: error.message });
      if (!data) return res.status(404).json({ success: false, message: 'Quotation not found' });
      const { data: lines } = await supabase.from('quotation_lines').select('*').eq('quotation_id', id).order('sort_order');
      return res.json({ success: true, data: mapQuotation(data, branchById, lines || []) });
    } catch (e) {
      return res.status(500).json({ success: false, message: e.message });
    }
  }
  const q = store.quotations.find((item) => item.id === id);
  if (!q) return res.status(404).json({ success: false, message: 'Quotation not found' });
  return res.json({ success: true, data: q });
});

// POST /api/quotations - Create quotation
router.post('/', async (req, res) => {
  const payload = req.body || {};
  const quoteId = payload.id || 'qt_' + Date.now();
  const totalAmount = Number(payload.total_amount ?? payload.totalAmount ?? 0) || 0;
  const subtotal = Number(payload.subtotal ?? totalAmount) || 0;
  const vatAmount = payload.vat_amount !== undefined ? (Number(payload.vat_amount) || 0) : Number((subtotal * 0.05).toFixed(2));
  const newQuotation = {
    id: quoteId,
    quotation_number: payload.quotation_number || payload.quoteNumber || ('QT-2026-' + Math.floor(100 + Math.random() * 900)),
    version: parseInt(payload.version, 10) || 1,
    status: payload.status || 'draft',
    valid_until: payload.valid_until || new Date(Date.now() + 1296000000).toISOString(),
    customer_id: payload.customer_id,
    customer_name: payload.customer_name || payload.customerName || 'Valued Customer',
    company: payload.company || payload.company_name || payload.customer_name || '',
    lead_id: payload.lead_id,
    prepared_by: payload.prepared_by || 'Field Sales Executive',
    terms: payload.terms || '50% Advance, 50% on completion. Valid 30 days.',
    subtotal,
    vat_amount: vatAmount,
    total_amount: totalAmount,
    items_count: Array.isArray(payload.items) ? payload.items.length : (payload.items_count || payload.itemsCount || 1),
    items: Array.isArray(payload.items) ? payload.items : [],
    client_email: payload.client_email || '',
    deal_id: payload.deal_id,
    created_at: payload.created_at || new Date().toISOString()
  };

  if (supabase) {
    if (!isUUID(payload.deal_id)) {
      if (!isMockFallbackEnabled()) {
        return res.status(400).json({ success: false, message: 'A valid deal_id (UUID) is required to create a quotation' });
      }
      console.warn('[Supabase Quotation Insert Skipped]: no deal_id (deals UUID) supplied; saved locally only');
    } else {
      try {
        const status = String(newQuotation.status).toLowerCase().replace(/\s+/g, '_');
        const sanitized = {
          branch_id: await resolveBranchId(supabase, payload.branch_id || payload.branch),
          deal_id: payload.deal_id,
          number: newQuotation.quotation_number,
          version: newQuotation.version,
          status: QUOTE_STATUSES.includes(status) ? status : 'draft',
          valid_until: newQuotation.valid_until,
          subtotal_aed: newQuotation.subtotal,
          vat_aed: newQuotation.vat_amount,
          total_aed: newQuotation.total_amount,
          terms: newQuotation.terms,
        };
        if (isUUID(payload.customer_id)) sanitized.contact_id = payload.customer_id;
        if (req.user && isUUID(req.user.id)) sanitized.created_by = req.user.id;

        const { data, error } = await supabase.from('quotations').insert([sanitized]).select().single();
        if (error) {
          console.error('[Supabase Quotation Insert Error]:', error.code, error.message);
          if (!isMockFallbackEnabled()) {
            return res.status(500).json({ success: false, message: `Failed to create quotation: ${error.message}` });
          }
        } else if (data) {
          let insertedLines = [];
          if (newQuotation.items.length > 0) {
            const lineRows = mapLinePayload(data.id, newQuotation.items);
            const { data: linesData, error: linesErr } = await supabase.from('quotation_lines').insert(lineRows).select();
            if (linesErr) console.warn('[Supabase Quotation Lines Insert Warning]:', linesErr.message);
            else insertedLines = linesData || [];
          }
          const branches = await getBranches(supabase);
          const branchById = Object.fromEntries(branches.map((b) => [b.id, b]));
          return res.status(201).json({
            success: true,
            message: 'Quotation created successfully',
            data: mapQuotation(data, branchById, insertedLines),
          });
        }
      } catch (e) {
        console.error('[Supabase Quotation Insert Error]:', e.message);
        if (!isMockFallbackEnabled()) {
          return res.status(500).json({ success: false, message: `Failed to create quotation: ${e.message}` });
        }
      }
    }
  }

  store.quotations.unshift(newQuotation);
  return res.status(201).json({ success: true, message: 'Quotation created successfully', data: newQuotation });
});

// PUT /api/quotations/:id - Update quotation
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Quotation not found' });
    const update = mapClientQuotationPatch(payload);
    if ((payload.branch_id || payload.branch) && !isBranchSales(req)) {
      update.branch_id = await resolveBranchId(supabase, payload.branch_id || payload.branch);
    }
    const result = await updateRow(supabase, 'quotations', id, update);
    if (!result.data) return sendUpdateFailure(res, 'Quotation', result);

    let lines = [];
    if (Array.isArray(payload.items)) {
      await supabase.from('quotation_lines').delete().eq('quotation_id', id);
      if (payload.items.length > 0) {
        const { data: insertedLines } = await supabase
          .from('quotation_lines')
          .insert(mapLinePayload(id, payload.items))
          .select();
        lines = insertedLines || [];
      }
    } else {
      const { data: existingLines } = await supabase.from('quotation_lines').select('*').eq('quotation_id', id).order('sort_order');
      lines = existingLines || [];
    }

    const branches = await getBranches(supabase);
    const branchById = Object.fromEntries(branches.map((b) => [b.id, b]));
    return res.json({
      success: true,
      message: 'Quotation updated successfully',
      data: mapQuotation(result.data, branchById, lines),
    });
  }

  const index = store.quotations.findIndex((q) => q.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Quotation not found' });
  store.quotations[index] = { ...store.quotations[index], ...payload };
  return res.json({ success: true, message: 'Quotation updated successfully', data: store.quotations[index] });
});

router.use('/:id/attachments', require('./attachments')('quotation'));

// DELETE /api/quotations/:id - Delete quotation
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Quotation not found' });
    try {
      const { data: atts } = await supabase
        .from('attachments')
        .select('id, storage_path')
        .eq('entity_type', 'quotation')
        .eq('entity_id', id);
      if (atts && atts.length > 0) {
        const paths = atts.map((a) => a.storage_path).filter(Boolean);
        if (paths.length > 0 && supabase.storage) {
          await supabase.storage.from(BUCKET).remove(paths);
        }
        await supabase.from('attachments').delete().eq('entity_type', 'quotation').eq('entity_id', id);
      }
    } catch (_) {}

    try { await supabase.from('quotation_lines').delete().eq('quotation_id', id); } catch (_) {}

    const { data, error } = await supabase.from('quotations').delete().eq('id', id).select('id');
    if (error) {
      console.error('[Supabase Quotation Delete Error]:', error.code, error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete quotation' });
    }
    if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'Quotation not found' });
    return res.json({ success: true, message: 'Quotation deleted successfully' });
  }

  const index = store.quotations.findIndex((q) => q.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Quotation not found' });
  store.quotations.splice(index, 1);
  return res.json({ success: true, message: 'Quotation deleted successfully' });
});

// POST /api/quotations/:id/submit-approval
router.post('/:id/submit-approval', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const result = await updateRow(supabase, 'quotations', id, { status: 'pending_approval' });
    if (result.data) return res.json({ success: true, message: 'Quotation updated', data: result.data });
    return sendUpdateFailure(res, 'Quotation', result);
  }
  const q = store.quotations.find((item) => item.id === id);
  if (!q) return res.status(404).json({ success: false, message: 'Quotation not found' });
  q.status = 'pending_approval';
  return res.json({ success: true, message: 'Submitted for approval', data: q });
});

// POST /api/quotations/:id/approve
router.post('/:id/approve', requireRole('admin', 'management'), async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const result = await updateRow(supabase, 'quotations', id, { status: 'approved' });
    if (result.data) return res.json({ success: true, message: 'Quotation updated', data: result.data });
    return sendUpdateFailure(res, 'Quotation', result);
  }
  const q = store.quotations.find((item) => item.id === id);
  if (!q) return res.status(404).json({ success: false, message: 'Quotation not found' });
  q.status = 'approved';
  return res.json({ success: true, message: 'Quotation approved', data: q });
});

// POST /api/quotations/:id/send
router.post('/:id/send', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const result = await updateRow(supabase, 'quotations', id, { status: 'sent' });
    if (result.data) return res.json({ success: true, message: 'Quotation updated', data: result.data });
    return sendUpdateFailure(res, 'Quotation', result);
  }
  const q = store.quotations.find((item) => item.id === id);
  if (!q) return res.status(404).json({ success: false, message: 'Quotation not found' });
  q.status = 'sent';
  return res.json({ success: true, message: 'Quotation sent to customer', data: q });
});

module.exports = router;
