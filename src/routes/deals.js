const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, sendUpdateFailure } = require('../utils/dbUpdate');
const {
  isUUID, getBranches, resolveBranchId, branchNameFor, normalizeLeadStage, sanitizePostgrestValue, isMockFallbackEnabled,
} = require('../utils/normalize');
const {
  sameBranch, branchFilterValues, resolveScopedWriteBranch, resolveScopedReadBranch, cleanDisplayBranch,
} = require('../utils/branchScope');

const DEAL_STAGES = ['site_survey', 'quotation_sent', 'negotiation', 'won', 'lost'];
const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

function deriveStatusFromStage(stage) {
  if (!stage) return 'new';
  switch (stage.toLowerCase()) {
    case 'new':
      return 'new';
    case 'contacted':
    case 'site_survey':
    case 'site survey':
      return 'contacted';
    case 'quotation_sent':
    case 'proposal sent':
    case 'proposal':
    case 'negotiation':
      return 'qualified';
    case 'won':
      return 'converted';
    case 'lost':
      return 'disqualified';
    default:
      return 'new';
  }
}

// Enforce branch scoping for branch_sales.
router.use((req, res, next) => {
  if (!isBranchSales(req)) return next();
  if (!req.user.branch) return res.status(403).json({ success: false, message: 'No branch assigned to your account' });
  if (req.method === 'GET') req.query.branch = resolveScopedReadBranch(req.user.branch, req.query.branch);
  if (req.method === 'POST' && req.body && typeof req.body === 'object') {
    req.body.branch = resolveScopedWriteBranch(req.user.branch, req.body.branch);
    delete req.body.branch_id;
  }
  next();
});

async function checkDealBranchAccess(req, id) {
  if (!isBranchSales(req) || !supabase || !isUUID(id)) return true;
  const { data: deal } = await supabase.from('deals').select('branch_id').eq('id', id).maybeSingle();
  if (deal && deal.branch_id) {
    const bName = await branchNameFor(supabase, deal.branch_id);
    return sameBranch(bName, req.user.branch);
  }
  const { data: lead } = await supabase.from('leads').select('branch').eq('id', id).maybeSingle();
  if (lead && lead.branch) {
    return sameBranch(lead.branch, req.user.branch);
  }
  return true;
}

// GET /api/deals and /api/deals/list
const getDealsHandler = async (req, res) => {
  const { branch, search, stage, page, limit } = req.query;

  if (supabase) {
    try {
      let query = supabase.from('deals').select('*').order('created_at', { ascending: false });
      if (stage && stage !== 'All') query = query.eq('stage', normalizeLeadStage(stage));
      if (branch && branch !== 'All') {
        const bId = await resolveBranchId(supabase, branch);
        if (bId) query = query.eq('branch_id', bId);
      }
      if (search) {
        const safeQ = sanitizePostgrestValue(search);
        if (safeQ) query = query.ilike('name', `%${safeQ}%`);
      }
      if (page || limit) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        query = query.range((pageNum - 1) * limitNum, pageNum * limitNum - 1);
      }
      const { data, error } = await query;
      if (!error) return res.json({ success: true, data: data || [] });
      console.warn('[Supabase Deals Query Notice]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load deals' });
      }
    } catch (e) {
      console.warn('[Supabase Deals Query Notice]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load deals' });
      }
    }
  }

  let list = [...(store.deals || [])];
  if (branch && branch !== 'All') {
    list = list.filter((d) => sameBranch(d.branch, branch));
  }
  if (stage && stage !== 'All') {
    list = list.filter((d) => (d.stage || '').toLowerCase() === stage.toLowerCase());
  }
  if (search) {
    const q = search.toLowerCase();
    list = list.filter((d) =>
      (d.title && d.title.toLowerCase().includes(q)) ||
      (d.company && d.company.toLowerCase().includes(q)) ||
      (d.customer_name && d.customer_name.toLowerCase().includes(q))
    );
  }

  return res.json({ success: true, data: list });
};

function leadToPipelineCard(l, branches = []) {
  return {
    id: l.id,
    lead_id: l.id,
    title: l.requirement ? (l.company_name ? (l.company_name + ' - ' + l.requirement) : l.requirement) : (l.company_name || 'Commercial Deal'),
    customer_name: l.contact_name || l.company_name || 'Client',
    company: l.company_name || '',
    company_name: l.company_name || '',
    requirement: l.requirement || '',
    estimated_value: parseFloat(l.estimated_value) || 0,
    amount: parseFloat(l.estimated_value) || 0,
    probability: 70,
    owner_name: l.owner_name || 'Unassigned',
    source: l.source || 'website',
    stage: l.stage || 'new',
    days_in_stage: 1,
    is_stalled: false,
    branch: cleanDisplayBranch(l.branch, l.branch_id, branches),
    created_at: l.created_at || new Date().toISOString()
  };
}

// GET /api/pipeline - Pipeline view
const getPipelineHandler = async (req, res) => {
  const { branch, page, limit } = req.query;

  if (supabase) {
    try {
      let query = supabase
        .from('leads')
        .select('id, company_name, contact_name, requirement, estimated_value, owner_name, source, stage, branch, branch_id, created_at')
        .order('created_at', { ascending: false });

      const branchFilters = branchFilterValues(branch);
      if (branchFilters) {
        if (branchFilters.length > 1) {
          query = query.in('branch', branchFilters);
        } else {
          const safeBranch = sanitizePostgrestValue(branchFilters[0]);
          if (safeBranch) query = query.ilike('branch', `%${safeBranch}%`);
        }
      }
      if (page || limit) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
        query = query.range((pageNum - 1) * limitNum, pageNum * limitNum - 1);
      }

      const { data: leadsData, error } = await query;
      if (!error) {
        const rows = leadsData || [];
        const hasMultiBranch = rows.some((r) => String(r.branch || '').includes(',') || !r.branch);
        const allBranches = hasMultiBranch ? await getBranches(supabase) : [];
        return res.json({ success: true, data: rows.map((l) => leadToPipelineCard(l, allBranches)) });
      }
      console.warn('[Pipeline Supabase Error]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load pipeline' });
      }
    } catch (e) {
      console.warn('[Pipeline Supabase Error]:', e);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load pipeline' });
      }
    }
  }

  let leads = [...(store.leads || [])];
  if (branch && branch !== 'All') leads = leads.filter((l) => sameBranch(l.branch, branch));
  return res.json({ success: true, data: leads.map(leadToPipelineCard) });
};

router.get('/', (req, res) => {
  if (req.baseUrl && req.baseUrl.endsWith('/pipeline')) {
    return getPipelineHandler(req, res);
  }
  return getDealsHandler(req, res);
});
router.get('/pipeline', getPipelineHandler);
router.get('/deals', getDealsHandler);

// GET /api/deals/:id
const getSingleDeal = async (req, res) => {
  const { id } = req.params;
  if (!(await checkDealBranchAccess(req, id))) {
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }
  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Deal not found' });
    const { data: deal, error } = await supabase.from('deals').select('*').eq('id', id).maybeSingle();
    if (error) return res.status(500).json({ success: false, message: 'Failed to load deal' });
    if (deal) return res.json({ success: true, data: deal });

    // Pipeline cards use lead IDs as deal IDs
    const { data: lead } = await supabase
      .from('leads')
      .select('id, company_name, contact_name, requirement, estimated_value, owner_name, source, stage, branch, created_at')
      .eq('id', id)
      .maybeSingle();
    if (lead) return res.json({ success: true, data: leadToPipelineCard(lead) });
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }

  const deal = store.deals.find((d) => d.id === id);
  if (!deal) return res.status(404).json({ success: false, message: 'Deal not found' });
  return res.json({ success: true, data: deal });
};
router.get('/:id', getSingleDeal);
router.get('/deals/:id', getSingleDeal);

// POST /api/deals
const createDealHandler = async (req, res) => {
  const payload = req.body || {};
  const newDeal = {
    id: payload.id || 'deal_' + Date.now(),
    title: payload.title || 'New Deal',
    company: payload.company || payload.company_name || payload.customer_name || '',
    customer_name: payload.customer_name || payload.company || '',
    stage: payload.stage || 'Site Survey',
    amount: parseFloat(payload.amount || payload.value || payload.estimated_value) || 0,
    probability: parseInt(payload.probability, 10) || 60,
    branch: payload.branch || 'Dubai',
    expected_close: payload.expected_close || new Date(Date.now() + 14 * 86400000).toISOString(),
    created_at: payload.created_at || new Date().toISOString()
  };

  if (supabase) {
    try {
      const stage = normalizeLeadStage(newDeal.stage);
      const sanitized = {
        branch_id: await resolveBranchId(supabase, payload.branch_id || newDeal.branch),
        name: newDeal.company ? `${newDeal.title} - ${newDeal.company}` : newDeal.title,
        value_aed: newDeal.amount,
        stage: DEAL_STAGES.includes(stage) ? stage : 'site_survey',
        probability: Math.max(0, Math.min(100, newDeal.probability)),
        expected_close: String(newDeal.expected_close).slice(0, 10),
      };
      if (isUUID(payload.lead_id)) sanitized.lead_id = payload.lead_id;
      const { data, error } = await supabase.from('deals').insert([sanitized]).select().single();
      if (!error && data) {
        return res.status(201).json({ success: true, message: 'Deal created successfully', data });
      }
      console.error('[Supabase Deals Insert Error]:', error && error.code, error && error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: `Failed to create deal: ${(error && error.message) || 'Database error'}` });
      }
    } catch (e) {
      console.error('[Supabase Deals Insert Warning]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: `Failed to create deal: ${e.message}` });
      }
    }
  }

  store.deals.unshift(newDeal);
  return res.status(201).json({ success: true, message: 'Deal created successfully', data: newDeal });
};

router.post('/', createDealHandler);
router.post('/deals', createDealHandler);

// PUT /api/deals/:id
const updateDealHandler = async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};

  if (!(await checkDealBranchAccess(req, id))) {
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Deal not found' });
    const dealUpdate = {};
    if (payload.name !== undefined || payload.title !== undefined) dealUpdate.name = payload.name || payload.title;
    if (payload.amount !== undefined || payload.value !== undefined || payload.value_aed !== undefined) {
      dealUpdate.value_aed = Number(payload.value_aed ?? payload.amount ?? payload.value) || 0;
    }
    if (payload.stage !== undefined) {
      const st = normalizeLeadStage(payload.stage);
      if (DEAL_STAGES.includes(st)) dealUpdate.stage = st;
    }
    if (payload.probability !== undefined) dealUpdate.probability = Math.max(0, Math.min(100, parseInt(payload.probability, 10) || 0));
    if (payload.expected_close !== undefined) dealUpdate.expected_close = String(payload.expected_close).slice(0, 10);

    const result = await updateRow(supabase, 'deals', id, Object.keys(dealUpdate).length ? dealUpdate : payload);
    if (result.data) return res.json({ success: true, message: 'Deal updated successfully', data: result.data });
    if (result.error) return sendUpdateFailure(res, 'Deal', result);

    // Pipeline cards may be backed by leads
    const leadPatch = {};
    if (payload.stage !== undefined) {
      leadPatch.stage = normalizeLeadStage(payload.stage);
      leadPatch.status = deriveStatusFromStage(leadPatch.stage);
    }
    if (payload.amount !== undefined || payload.estimated_value !== undefined) {
      leadPatch.estimated_value = Number(payload.estimated_value ?? payload.amount) || 0;
    }
    if (Object.keys(leadPatch).length > 0) {
      const leadRes = await updateRow(supabase, 'leads', id, leadPatch);
      if (leadRes.data) return res.json({ success: true, message: 'Deal updated successfully', data: leadRes.data });
    }
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }

  const index = store.deals.findIndex((d) => d.id === id);
  if (index !== -1) {
    store.deals[index] = { ...store.deals[index], ...payload };
    return res.json({ success: true, message: 'Deal updated successfully', data: store.deals[index] });
  }

  const lead = (store.leads || []).find((l) => l.id === id);
  if (lead) {
    if (payload.stage) lead.stage = payload.stage;
    if (payload.amount) lead.estimated_value = payload.amount;
    return res.json({ success: true, message: 'Deal updated successfully', data: lead });
  }

  return res.status(404).json({ success: false, message: 'Deal not found' });
};

router.put('/:id', updateDealHandler);
router.put('/deals/:id', updateDealHandler);

// DELETE /api/deals/:id
const deleteDealHandler = async (req, res) => {
  const { id } = req.params;
  if (!(await checkDealBranchAccess(req, id))) {
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }
  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Deal not found' });
    const { data, error } = await supabase.from('deals').delete().eq('id', id).select('id');
    if (error) {
      console.error('[Supabase Deals Delete Warning]:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete deal' });
    }
    if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'Deal not found' });
    return res.json({ success: true, message: 'Deal deleted successfully' });
  }

  const index = store.deals.findIndex((d) => d.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Deal not found' });
  store.deals.splice(index, 1);
  return res.json({ success: true, message: 'Deal deleted successfully' });
};

router.delete('/:id', deleteDealHandler);
router.delete('/deals/:id', deleteDealHandler);

// PATCH /api/pipeline/deals/:id/stage
const updateStageHandler = async (req, res) => {
  const { id } = req.params;
  const { stage, lost_reason } = req.body || {};
  const normalizedStage = normalizeLeadStage(stage);
  const derivedStatus = deriveStatusFromStage(normalizedStage);

  if (!(await checkDealBranchAccess(req, id))) {
    return res.status(404).json({ success: false, message: 'Deal not found' });
  }

  if (supabase) {
    const updateData = { stage: normalizedStage, status: derivedStatus };
    if (lost_reason) updateData.lost_reason = lost_reason;
    const result = await updateRow(supabase, 'leads', id, updateData);
    if (result.data) return res.json({ success: true, message: 'Deal stage updated', data: result.data });
    return sendUpdateFailure(res, 'Deal', result);
  }

  const deal = (store.leads || []).find((d) => d.id === id);
  if (deal) {
    deal.stage = normalizedStage;
    deal.status = derivedStatus;
    if (lost_reason) deal.lost_reason = lost_reason;
    return res.json({ success: true, message: 'Deal stage updated', data: deal });
  }

  return res.status(404).json({ success: false, message: 'Deal not found' });
};

router.patch('/pipeline/deals/:id/stage', updateStageHandler);
router.patch('/deals/:id/stage', updateStageHandler);
router.patch('/:id/stage', updateStageHandler);

module.exports = router;
