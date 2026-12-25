const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, sendUpdateFailure } = require('../utils/dbUpdate');
const mailer = require('../utils/mailer');
const { validateLeadSchedule } = require('../utils/validators');
const { createLimiter } = require('../utils/passwordReset');
const attachmentRoutes = require('./attachments');
const {
  isUUID, getBranches, resolveBranchId, normalizeLeadSource, normalizeLeadStage, normalizeActivityType,
  sanitizePostgrestValue, isMockFallbackEnabled,
} = require('../utils/normalize');
const {
  sameBranch, branchFilterValues, resolveScopedWriteBranch, resolveScopedReadBranch, cleanDisplayBranch,
} = require('../utils/branchScope');

const BUCKET = process.env.ATTACHMENTS_BUCKET || 'attachments';
const sendEmailLimiter = createLimiter(20);
const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

// branch_sales only see/modify their assigned branch(es): list is scoped to them, writes must be a single assigned branch.
router.use((req, res, next) => {
  if (!isBranchSales(req)) return next();
  if (!req.user.branch) return res.status(403).json({ success: false, message: 'No branch assigned to your account' });
  if (req.method === 'GET' && req.path === '/') {
    req.query.branch = resolveScopedReadBranch(req.user.branch, req.query.branch);
  }
  const writesLead = (req.method === 'POST' && req.path === '/') || (req.method === 'PUT' && /^\/[^/]+$/.test(req.path));
  if (writesLead && req.body && typeof req.body === 'object') {
    req.body.branch = resolveScopedWriteBranch(req.user.branch, req.body.branch);
    delete req.body.branch_id;
  }
  next();
});

// Any /:id route: hide leads from other branches (404) for branch_sales.
router.param('id', async (req, res, next, id) => {
  if (!isBranchSales(req) || !supabase || !/^[0-9a-f-]{36}$/i.test(id)) return next();
  const { data } = await supabase.from('leads').select('branch').eq('id', id).maybeSingle();
  if (data && !sameBranch(data.branch, req.user.branch)) return res.status(404).json({ success: false, message: 'Lead not found' });
  next();
});

// GET /api/leads - List leads with search, filter, pagination
router.get('/', async (req, res) => {
  const { search, branch, owner, source, status, stage, page = 1, limit = 10 } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 10));

  if (supabase) {
    try {
      let query = supabase.from('leads').select('*', { count: 'exact' });
      const branchFilters = branchFilterValues(branch);
      if (branchFilters) {
        // Also include exact spellings from public.branches (code, name, short_name, city)
        // so custom or newly added branch labels always match saved leads.
        const allBranches = await getBranches(supabase);
        const expanded = new Set(branchFilters);
        for (const b of allBranches) {
          if ([b.code, b.name, b.short_name, b.city].some((v) => v && sameBranch(v, branch))) {
            for (const v of [b.code, b.name, b.short_name, b.city]) {
              if (v && String(v).trim()) expanded.add(String(v).trim());
            }
          }
        }
        const values = [...expanded];
        if (values.length > 1) {
          query = query.in('branch', values);
        } else {
          const safeBranch = sanitizePostgrestValue(values[0]);
          if (safeBranch) query = query.ilike('branch', `%${safeBranch}%`);
        }
      }
      if (search) {
        const safeQ = sanitizePostgrestValue(search);
        if (safeQ) {
          query = query.or(
            `contact_name.ilike.%${safeQ}%,company_name.ilike.%${safeQ}%,requirement.ilike.%${safeQ}%,phone.ilike.%${safeQ}%,email.ilike.%${safeQ}%`
          );
        }
      }
      if (owner && owner !== 'All') {
        if (isUUID(owner)) {
          query = query.eq('owner_id', owner);
        } else {
          const safeOwner = sanitizePostgrestValue(owner);
          if (safeOwner) query = query.ilike('owner_name', `%${safeOwner}%`);
        }
      }
      if (source && source !== 'All') query = query.eq('source', source);
      if (status && status !== 'All') query = query.eq('status', status);
      if (stage && stage !== 'All') query = query.eq('stage', stage);

      const from = (pageNum - 1) * limitNum;
      const to = from + limitNum - 1;

      const { data, count, error } = await query.range(from, to).order('created_at', { ascending: false });

      if (!error && data) {
        const hasMultiBranch = data.some((r) => String(r.branch || '').includes(','));
        const allBranches = hasMultiBranch ? await getBranches(supabase) : [];
        const cleaned = hasMultiBranch
          ? data.map((r) => ({ ...r, branch: cleanDisplayBranch(r.branch, r.branch_id, allBranches) }))
          : data;
        const total = typeof count === 'number' ? count : cleaned.length;
        return res.json({
          success: true,
          data: cleaned,
          pagination: {
            page: pageNum,
            limit: limitNum,
            totalItems: total,
            totalPages: Math.ceil(total / limitNum) || 1,
          }
        });
      }
      console.error('Supabase leads query error:', error && error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load leads' });
      }
    } catch (err) {
      console.error('Supabase query error:', err);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load leads' });
      }
    }
  }

  // Fallback to local store
  let filtered = [...store.leads];
  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter((l) =>
      (l.contact_name || '').toLowerCase().includes(q) ||
      (l.company_name || '').toLowerCase().includes(q) ||
      (l.requirement || '').toLowerCase().includes(q) ||
      (l.phone || '').toLowerCase().includes(q) ||
      (l.email || '').toLowerCase().includes(q)
    );
  }
  if (branch && branch !== 'All') {
    filtered = filtered.filter((l) => sameBranch(l.branch, branch));
  }
  if (owner && owner !== 'All') {
    const o = owner.toLowerCase();
    filtered = filtered.filter((l) => l.owner_id === owner || (l.owner_name || '').toLowerCase().includes(o));
  }
  if (source && source !== 'All') filtered = filtered.filter((l) => l.source === source);
  if (status && status !== 'All') filtered = filtered.filter((l) => l.status === status);
  if (stage && stage !== 'All') filtered = filtered.filter((l) => l.stage === stage);

  const startIndex = (pageNum - 1) * limitNum;
  const paginated = filtered.slice(startIndex, startIndex + limitNum);

  return res.json({
    success: true,
    data: paginated,
    pagination: {
      page: pageNum,
      limit: limitNum,
      totalItems: filtered.length,
      totalPages: Math.ceil(filtered.length / limitNum) || 1,
    }
  });
});

// GET /api/leads/:id - Get lead details
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const { data, error } = await supabase.from('leads').select('*').eq('id', id).maybeSingle();
    if (error) {
      console.error('[Supabase Lead Detail Error]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load lead' });
      }
    } else if (data) {
      if (String(data.branch || '').includes(',')) {
        const allBranches = await getBranches(supabase);
        data.branch = cleanDisplayBranch(data.branch, data.branch_id, allBranches);
      }
      if ((data.latitude == null || data.longitude == null || !data.location) && isUUID(id)) {
        try {
          const { data: act } = await supabase
            .from('activities')
            .select('latitude, longitude, body')
            .eq('lead_id', id)
            .not('latitude', 'is', null)
            .not('longitude', 'is', null)
            .order('occurred_at', { ascending: false })
            .limit(1);
          if (act && act.length > 0) {
            if (data.latitude == null) data.latitude = Number(act[0].latitude);
            if (data.longitude == null) data.longitude = Number(act[0].longitude);
            if (!data.location) {
              const lines = String(act[0].body || '').split('\n');
              for (const line of lines) {
                if (line.startsWith('Location: ')) data.location = line.replace('Location: ', '').trim();
              }
              if (!data.location) data.location = `${Number(act[0].latitude).toFixed(5)}, ${Number(act[0].longitude).toFixed(5)}`;
            }
          }
        } catch (_) {}
      }
      return res.json({ success: true, data });
    } else if (!isMockFallbackEnabled()) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
  }

  const lead = store.leads.find((l) => l.id === id);
  if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
  return res.json({ success: true, data: lead });
});

const cleanOptionalText = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());

const LEAD_COLUMNS = new Set([
  'id', 'branch_id', 'contact_id', 'company_id', 'campaign_id', 'title', 'requirement', 'product_interest',
  'source', 'source_detail', 'external_ref', 'status', 'owner_id', 'ai_summary', 'ai_category', 'ai_urgency',
  'duplicate_of', 'first_response_at', 'latitude', 'longitude', 'created_at', 'customer_id', 'contact_name',
  'designation', 'contact_name_2', 'contact_number_2', 'designation_2',
  'company_name', 'phone', 'email', 'whatsapp_number', 'location', 'campaign', 'captured_by', 'owner_name',
  'branch', 'estimated_value', 'stage', 'ai_next_step', 'ai_draft_reply', 'is_duplicate', 'industry_id',
  'next_follow_up_at', 'next_follow_up_type',
]);

function deriveStatusFromStage(stage) {
  if (!stage) return 'new';
  switch (stage.toLowerCase()) {
    case 'new':
      return 'new';
    case 'contacted':
    case 'site_survey':
      return 'contacted';
    case 'quotation_sent':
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

async function findOrCreateCustomerForLead(payload) {
  const phone = String(payload.phone || '').trim();
  const email = String(payload.email || '').trim();
  const companyName = String(payload.company_name || '').trim();

  if (supabase) {
    // Reuse an existing customer matching phone, email, or company name to avoid duplicates.
    try {
      if (phone) {
        const { data: existing } = await supabase.from('customers').select('id').eq('phone', phone).limit(1);
        if (existing && existing.length > 0) return existing[0].id;
      }
      if (email) {
        const { data: existing } = await supabase.from('customers').select('id').ilike('email', email).limit(1);
        if (existing && existing.length > 0) return existing[0].id;
      }
      if (!phone && !email && companyName) {
        const { data: existing } = await supabase.from('customers').select('id').ilike('company_name', companyName).limit(1);
        if (existing && existing.length > 0) return existing[0].id;
      }
    } catch (_) {}
  }

  const newCust = {
    id: randomUUID(),
    name: payload.contact_name || payload.name || companyName || 'New Customer',
    company_name: companyName,
    email,
    phone,
    whatsapp_number: payload.whatsapp_number || phone,
    designation: cleanOptionalText(payload.designation) || '',
    contact_name_2: cleanOptionalText(payload.contact_name_2) || '',
    contact_number_2: cleanOptionalText(payload.contact_number_2) || '',
    designation_2: cleanOptionalText(payload.designation_2) || '',
    branch: payload.branch || 'Dubai',
    ...(isUUID(payload.industry_id) ? { industry_id: payload.industry_id } : {}),
    created_at: new Date().toISOString(),
  };

  if (supabase) {
    try {
      let sanitizedCust = { ...newCust };
      let { data: custData, error: custErr } = await supabase.from('customers').insert([sanitizedCust]).select().single();
      let retries = 8;
      while (custErr && retries > 0) {
        retries--;
        if (custErr.code === 'PGRST204') {
          const match = /Could not find the '(.+?)' column/.exec(custErr.message || '');
          if (match && match[1]) {
            delete sanitizedCust[match[1]];
            const retry = await supabase.from('customers').insert([sanitizedCust]).select().single();
            custData = retry.data;
            custErr = retry.error;
            continue;
          }
        }
        break;
      }
      if (!custErr && custData) return custData.id;
      if (custErr) console.warn('[Supabase Auto-Customer Insert Warning]:', custErr.code, custErr.message);
    } catch (e) {
      console.warn('Customer insertion notice:', e.message);
    }
    if (!isMockFallbackEnabled()) return null;
  }

  store.customers.unshift(newCust);
  return newCust.id;
}

async function resolveActorName(userId) {
  if (!supabase || !userId) return '';
  try {
    const { data } = await supabase.from('users').select('name, username').eq('id', userId).maybeSingle();
    if (data) return String(data.name || data.username || '').trim();
  } catch (_) {}
  return '';
}

const inFlightLeadCreates = new Set();
const recentLeadCreates = new Map();
const RECENT_LEAD_TTL_MS = 15 * 1000;

function leadDedupKey(payload) {
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    norm(payload.company_name),
    norm(payload.contact_name || payload.name),
    norm(payload.requirement),
  ].join('|');
}

function pruneRecentLeads() {
  const now = Date.now();
  for (const [k, ts] of recentLeadCreates.entries()) {
    if (now - ts > RECENT_LEAD_TTL_MS) recentLeadCreates.delete(k);
  }
}

async function findExistingDuplicateLead(payload) {
  const company = String(payload.company_name || '').trim();
  const contact = String(payload.contact_name || payload.name || '').trim();
  const reqText = String(payload.requirement || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!company && !contact) return null;

  const isReqMatch = (existing) => {
    const exReq = String(existing.requirement || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return exReq === reqText;
  };
  const isRecent = (existing) => {
    if (!existing.created_at) return false;
    const t = new Date(existing.created_at).getTime();
    return !isNaN(t) && Date.now() - t < 2 * 60 * 1000;
  };
  const isOpen = (existing) => {
    const st = String(existing.stage || '').toLowerCase();
    const status = String(existing.status || '').toLowerCase();
    return !['lost', 'closed_lost', 'won'].includes(st) && !['disqualified', 'converted'].includes(status);
  };

  if (supabase) {
    try {
      let query = supabase
        .from('leads')
        .select('id, company_name, contact_name, requirement, stage, status, created_at')
        .limit(10);
      if (company) query = query.ilike('company_name', company);
      if (contact) query = query.ilike('contact_name', contact);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        return data.find((r) => isReqMatch(r) && (isOpen(r) || isRecent(r))) || null;
      }
    } catch (_) {}
    return null;
  }

  return (store.leads || []).find((r) => {
    const cMatch = !company || String(r.company_name || '').trim().toLowerCase() === company.toLowerCase();
    const pMatch = !contact || String(r.contact_name || '').trim().toLowerCase() === contact.toLowerCase();
    return cMatch && pMatch && isReqMatch(r) && (isOpen(r) || isRecent(r));
  }) || null;
}

// POST /api/leads - Create new lead
router.post('/', async (req, res) => {
  const payload = { ...(req.body || {}) };
  const schedule = validateLeadSchedule(payload);
  if (schedule.error) return res.status(400).json({ success: false, message: schedule.error });

  pruneRecentLeads();
  const dedupKey = leadDedupKey(payload);
  const hasIdentity = Boolean(String(payload.company_name || '').trim() || String(payload.contact_name || payload.name || '').trim());
  if (hasIdentity && (inFlightLeadCreates.has(dedupKey) || recentLeadCreates.has(dedupKey))) {
    return res.status(409).json({
      success: false,
      message: 'This lead is already being saved or was just created. Please do not submit again.',
    });
  }

  if (hasIdentity) {
    const dup = await findExistingDuplicateLead(payload);
    if (dup) {
      const label = [dup.company_name, dup.contact_name].filter(Boolean).join(' - ');
      return res.status(409).json({
        success: false,
        message: `Duplicate lead: "${label}" already exists.`,
      });
    }
    inFlightLeadCreates.add(dedupKey);
  }

  let succeeded = false;
  try {
    // Step 1: Always save / resolve the customer first, then link its ID to customer_id & company_id.
    let customerId = isUUID(payload.customer_id) ? payload.customer_id : null;
    if (!customerId && (payload.create_customer !== false || payload.company_name || payload.contact_name || payload.phone || payload.email)) {
      customerId = await findOrCreateCustomerForLead(payload);
    }

  delete payload.create_customer;
  const leadId = isUUID(payload.id) ? payload.id : randomUUID();
  const leadStage = normalizeLeadStage(payload.stage || 'new');
  const leadStatus = payload.status && payload.status !== 'new' ? payload.status : deriveStatusFromStage(leadStage);
  const leadTitle = payload.title || payload.requirement || payload.contact_name || payload.company_name || 'New Lead Enquiry';

  // Extract and validate device GPS coordinates
  const lat = payload.latitude != null && payload.latitude !== '' ? Number(payload.latitude) : null;
  const lon = payload.longitude != null && payload.longitude !== '' ? Number(payload.longitude) : null;
  const validLat = lat != null && !isNaN(lat) ? lat : null;
  const validLon = lon != null && !isNaN(lon) ? lon : null;

  let locationStr = (payload.location || payload.emirate || '').trim();
  const branchName = (payload.branch || '').trim().toLowerCase();

  const isBranchValue = !locationStr ||
    (branchName && (locationStr.toLowerCase() === branchName || locationStr.toLowerCase() === `${branchName}, uae`)) ||
    ['dubai', 'dubai, uae', 'rak', 'ras al khaimah', 'sharjah', 'sharjah, uae', 'dxb', 'fzc', 'abu dhabi'].includes(locationStr.toLowerCase());

  if (validLat != null && validLon != null) {
    if (!locationStr || isBranchValue) {
      locationStr = `${validLat.toFixed(5)}, ${validLon.toFixed(5)}`;
    }
  } else if (isBranchValue) {
    locationStr = '';
  }

  const userId = req.user && req.user.id ? String(req.user.id) : null;
  const actorName = (!payload.captured_by || !payload.owner_name) ? await resolveActorName(userId) : '';
  const newLead = {
    id: leadId,
    title: leadTitle,
    contact_name: payload.contact_name || payload.name || '',
    designation: cleanOptionalText(payload.designation),
    contact_name_2: cleanOptionalText(payload.contact_name_2),
    contact_number_2: cleanOptionalText(payload.contact_number_2),
    designation_2: cleanOptionalText(payload.designation_2),
    company_name: payload.company_name || '',
    phone: payload.phone || '',
    email: payload.email || '',
    whatsapp_number: payload.whatsapp_number || payload.phone || '',
    location: locationStr,
    latitude: validLat,
    longitude: validLon,
    requirement: payload.requirement || leadTitle,
    source: normalizeLeadSource(payload.source),
    source_detail: payload.source_detail || (payload.source && normalizeLeadSource(payload.source) !== payload.source ? payload.source : ''),
    campaign: payload.campaign || '',
    captured_by: payload.captured_by || actorName || '',
    captured_by_user_id: userId || undefined,
    created_by: isUUID(userId) ? userId : undefined,
    owner_name: payload.owner_name || actorName || '',
    branch: payload.branch || 'Dubai',
    estimated_value: parseFloat(payload.estimated_value) || 0,
    product_interest: payload.product_interest || '',
    status: leadStatus,
    stage: leadStage,
    ai_summary: payload.ai_summary || '',
    ai_category: payload.ai_category || '',
    ai_urgency: (payload.ai_urgency || 'low').toLowerCase(),
    ai_next_step: payload.ai_next_step || '',
    ai_draft_reply: payload.ai_draft_reply || '',
    is_duplicate: payload.is_duplicate === true,
    created_at: schedule.values.created_at || new Date().toISOString(),
  };
  if (schedule.values.next_follow_up_at) newLead.next_follow_up_at = schedule.values.next_follow_up_at;
  if (schedule.values.next_follow_up_type) newLead.next_follow_up_type = schedule.values.next_follow_up_type;

  if (isUUID(customerId)) {
    newLead.customer_id = customerId;
    newLead.company_id = customerId;
  }
  const resolvedOwnerId = isUUID(payload.owner_id) ? payload.owner_id : (isUUID(userId) ? userId : null);
  if (resolvedOwnerId) newLead.owner_id = resolvedOwnerId;
  if (isUUID(payload.branch_id)) newLead.branch_id = payload.branch_id;
  if (isUUID(payload.industry_id)) newLead.industry_id = payload.industry_id;

  if (supabase) {
    const validBranchId = await resolveBranchId(supabase, newLead.branch_id || newLead.branch || payload.branch);
    if (validBranchId) newLead.branch_id = validBranchId;

    if (newLead.owner_id) {
      const { data: uCheck } = await supabase.from('users').select('id').eq('id', newLead.owner_id).maybeSingle();
      if (!uCheck || !uCheck.id) {
        const { data: pCheck } = await supabase.from('profiles').select('id').eq('id', newLead.owner_id).maybeSingle();
        if (!pCheck || !pCheck.id) delete newLead.owner_id;
      }
    }

    if (newLead.customer_id) {
      const { data: cCheck } = await supabase.from('customers').select('id').eq('id', newLead.customer_id).maybeSingle();
      if (!cCheck || !cCheck.id) {
        delete newLead.customer_id;
        delete newLead.company_id;
      } else {
        newLead.company_id = cCheck.id;
      }
    }

    let sanitized = { ...newLead };
    if (!sanitized.customer_id) delete sanitized.customer_id;
    if (!sanitized.company_id) delete sanitized.company_id;
    if (!sanitized.owner_id) delete sanitized.owner_id;

    if (!sanitized.product_interest || sanitized.product_interest === '') {
      delete sanitized.product_interest;
    } else if (!Array.isArray(sanitized.product_interest)) {
      sanitized.product_interest = [sanitized.product_interest];
    }

    let { data, error } = await supabase.from('leads').insert([sanitized]).select().single();

    let maxRetries = 10;
    while (error && maxRetries > 0) {
      maxRetries--;
      const fullErr = `${error.details || ''} ${error.detail || ''} ${error.message || ''}`;
      console.warn('[Supabase Lead Insert Error]:', error.code, fullErr);

      if (error.code === 'PGRST204') {
        const match = /Could not find the '(.+?)' column/.exec(fullErr);
        if (match && match[1]) delete sanitized[match[1]];
        else break;
      } else if (error.code === '23503') {
        const match = /Key \((.+?)\)=\((.+?)\) is not present in table/.exec(fullErr) ||
                      /violates foreign key constraint "leads_(.+?)_fkey"/.exec(fullErr);
        if (match && match[1]) {
          if (match[1] !== 'branch_id') delete sanitized[match[1]];
        } else {
          delete sanitized.owner_id;
          delete sanitized.customer_id;
          delete sanitized.contact_id;
          delete sanitized.company_id;
          delete sanitized.campaign_id;
          delete sanitized.created_by;
        }
      } else if (error.code === '23502') {
        const match = /null value in column "(.+?)"/.exec(fullErr);
        if (match && match[1]) {
          const col = match[1];
          if (col === 'branch_id') {
            const { data: bData } = await supabase.from('branches').select('id').limit(1).single();
            if (bData && bData.id) sanitized.branch_id = bData.id;
          } else if (col === 'title') {
            sanitized.title = payload.title || payload.requirement || payload.contact_name || payload.company_name || 'New Lead';
          } else if (col === 'source') {
            sanitized.source = 'website';
          } else if (col === 'status') {
            sanitized.status = 'new';
          }
        } else break;
      } else if (error.code === '22P02') {
        const match = /invalid input syntax for type (.+?): "(.+?)"/.exec(fullErr);
        if (match) {
          const badVal = match[2];
          for (const k of Object.keys(sanitized)) {
            if (sanitized[k] === badVal) delete sanitized[k];
          }
        } else break;
      } else {
        break;
      }

      const retry = await supabase.from('leads').insert([sanitized]).select().single();
      data = retry.data;
      error = retry.error;
    }

    if (!error && data) {
      console.log('[Supabase Lead Inserted Successfully]:', data.id);
      succeeded = true;
      return res.status(201).json({ success: true, message: 'Lead & Customer created successfully in Supabase', data });
    }

    if (error) {
      console.error('[Supabase Lead Final Error]:', error);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({
          success: false,
          message: `Failed to save Lead to database: ${error.message || 'Database error'}`,
          error: error.message
        });
      }
    }
  }

    store.leads.unshift(newLead);
    succeeded = true;
    return res.status(201).json({ success: true, message: 'Lead & Customer created successfully', data: newLead });
  } finally {
    if (hasIdentity) {
      inFlightLeadCreates.delete(dedupKey);
      if (succeeded) recentLeadCreates.set(dedupKey, Date.now());
    }
  }
});

// PUT /api/leads/:id - Update lead details
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const payload = { ...(req.body || {}) };
  const schedule = validateLeadSchedule(payload);
  if (schedule.error) return res.status(400).json({ success: false, message: schedule.error });
  Object.assign(payload, schedule.values);
  if (payload.created_at == null || payload.created_at === '') delete payload.created_at;

  if (payload.stage) payload.stage = normalizeLeadStage(payload.stage);
  if (payload.source) payload.source = normalizeLeadSource(payload.source);
  if (payload.stage && !payload.status) {
    payload.status = deriveStatusFromStage(payload.stage);
  }

  if (payload.latitude !== undefined) {
    const lat = payload.latitude != null && payload.latitude !== '' ? Number(payload.latitude) : null;
    payload.latitude = lat != null && !isNaN(lat) ? lat : null;
  }
  if (payload.longitude !== undefined) {
    const lon = payload.longitude != null && payload.longitude !== '' ? Number(payload.longitude) : null;
    payload.longitude = lon != null && !isNaN(lon) ? lon : null;
  }
  if (payload.latitude != null && payload.longitude != null) {
    const bName = (payload.branch || '').trim().toLowerCase();
    const loc = (payload.location || '').trim().toLowerCase();
    if (!loc || loc === bName || loc === `${bName}, uae` || ['dubai', 'dubai, uae', 'rak', 'sharjah'].includes(loc)) {
      payload.location = `${payload.latitude.toFixed(5)}, ${payload.longitude.toFixed(5)}`;
    }
  }

  if (supabase) {
    const update = {};
    for (const [k, v] of Object.entries(payload)) {
      if (LEAD_COLUMNS.has(k) && k !== 'id') update[k] = v;
    }
    for (const field of ['designation', 'contact_name_2', 'contact_number_2', 'designation_2']) {
      if (field in update) update[field] = cleanOptionalText(update[field]);
    }
    if ('product_interest' in update) {
      const pi = update.product_interest;
      if (Array.isArray(pi)) {
        update.product_interest = pi.map((x) => String(x).trim()).filter(Boolean);
      } else if (pi == null || String(pi).trim() === '') {
        update.product_interest = null;
      } else {
        update.product_interest = String(pi).replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean);
      }
    }
    if (update.branch_id || update.branch) {
      update.branch_id = await resolveBranchId(supabase, update.branch_id || update.branch);
    }

    // Keep customer_id, company_id, captured_by_user_id, created_by, and owner_id populated on edits too.
    if (isUUID(update.customer_id)) {
      update.company_id = update.customer_id;
    } else if (isUUID(id)) {
      const { data: existingLead } = await supabase
        .from('leads')
        .select('customer_id, company_id, captured_by_user_id, created_by, owner_id, contact_name, company_name, phone, email, branch')
        .eq('id', id)
        .maybeSingle();
      if (existingLead) {
        let linkedCustomerId = existingLead.customer_id || existingLead.company_id || null;
        if (!linkedCustomerId && (payload.contact_name || payload.company_name || payload.phone || existingLead.contact_name || existingLead.company_name)) {
          linkedCustomerId = await findOrCreateCustomerForLead({
            ...existingLead,
            ...payload,
          });
        }
        if (isUUID(linkedCustomerId)) {
          if (!existingLead.customer_id) update.customer_id = linkedCustomerId;
          if (!existingLead.company_id) update.company_id = linkedCustomerId;
        }
        const actorId = req.user && req.user.id ? String(req.user.id) : null;
        if (actorId) {
          if (!existingLead.captured_by_user_id) update.captured_by_user_id = actorId;
          if (!existingLead.created_by && isUUID(actorId)) update.created_by = actorId;
          if (!existingLead.owner_id && isUUID(actorId)) update.owner_id = actorId;
        }
      }
    }

    const result = await updateRow(supabase, 'leads', id, update);
    if (result.data) return res.json({ success: true, message: 'Lead updated successfully', data: result.data });
    return sendUpdateFailure(res, 'Lead', result);
  }

  const index = store.leads.findIndex((l) => l.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Lead not found' });

  store.leads[index] = { ...store.leads[index], ...payload };
  return res.json({ success: true, message: 'Lead updated successfully', data: store.leads[index] });
});

router.use('/:id/attachments', attachmentRoutes('lead'));

// POST /api/leads/:id/send-email - send an email to the lead/customer on behalf of the current user
router.post('/:id/send-email', async (req, res) => {
  const limiterKey = (req.user && req.user.id) || req.ip || 'anon';
  if (!sendEmailLimiter.allow(limiterKey)) {
    return res.status(429).json({ success: false, message: 'Too many emails sent. Please wait before sending more.' });
  }
  const { to, subject, body, sender_name, sender_email } = req.body || {};
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!to || !emailRe.test(String(to).trim())) {
    return res.status(400).json({ success: false, message: 'A valid recipient email address is required' });
  }
  if (!body || !String(body).trim()) {
    return res.status(400).json({ success: false, message: 'Email message is empty' });
  }
  if (!mailer.isConfigured()) {
    return res.status(503).json({
      success: false,
      message: 'Email sending is not configured on the server. Set SMTP_HOST, SMTP_USER, SMTP_PASS (and SMTP_FROM) on the API host.',
    });
  }
  try {
    await mailer.sendLeadEmail({
      to: String(to).trim(),
      subject: String(subject || '').trim() || 'Follow-up from Infocare',
      body: String(body),
      senderName: sender_name,
      senderEmail: emailRe.test(String(sender_email || '').trim()) ? String(sender_email).trim() : null,
    });
    return res.json({ success: true, message: `Email sent to ${String(to).trim()}` });
  } catch (err) {
    console.error('[Send Email Error]:', err.message);
    return res.status(502).json({ success: false, message: `Email could not be sent: ${err.message}` });
  }
});

// PATCH /api/leads/:id/status - Update lead status
router.patch('/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};

  if (supabase) {
    const result = await updateRow(supabase, 'leads', id, { status });
    if (result.data) return res.json({ success: true, message: 'Lead status updated', data: result.data });
    return sendUpdateFailure(res, 'Lead', result);
  }

  const lead = store.leads.find((l) => l.id === id);
  if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

  lead.status = status;
  return res.json({ success: true, message: 'Lead status updated', data: lead });
});

// PATCH /api/leads/:id/owner - Update lead owner
router.patch('/:id/owner', async (req, res) => {
  const { id } = req.params;
  const { owner_id, owner_name } = req.body || {};

  if (supabase) {
    const update = {};
    if (owner_id !== undefined) update.owner_id = isUUID(owner_id) ? owner_id : null;
    if (owner_name !== undefined) update.owner_name = String(owner_name || '').trim();
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ success: false, message: 'owner_id or owner_name is required' });
    }
    const result = await updateRow(supabase, 'leads', id, update);
    if (result.data) return res.json({ success: true, message: 'Lead owner updated', data: result.data });
    return sendUpdateFailure(res, 'Lead', result);
  }

  const lead = store.leads.find((l) => l.id === id);
  if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

  lead.owner_id = owner_id || lead.owner_id;
  lead.owner_name = owner_name || lead.owner_name;
  return res.json({ success: true, message: 'Lead owner updated', data: lead });
});

// POST /api/leads/:id/convert - Convert lead to customer/deal
router.post('/:id/convert', async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    const { data: lead, error: leadErr } = await supabase.from('leads').select('*').eq('id', id).maybeSingle();
    if (leadErr) return res.status(500).json({ success: false, message: 'Failed to look up lead' });
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

    let customer = null;
    if (isUUID(lead.customer_id)) {
      const { data: existing } = await supabase.from('customers').select('*').eq('id', lead.customer_id).maybeSingle();
      customer = existing || null;
    }
    if (!customer) {
      const customerId = await findOrCreateCustomerForLead(lead);
      if (customerId) {
        const { data: fetched } = await supabase.from('customers').select('*').eq('id', customerId).maybeSingle();
        customer = fetched || { id: customerId, name: lead.contact_name, company_name: lead.company_name };
      }
    }

    const leadUpdate = { status: 'converted', stage: 'won' };
    if (customer && isUUID(customer.id)) leadUpdate.customer_id = customer.id;
    const updated = await updateRow(supabase, 'leads', id, leadUpdate);
    if (!updated.data) return sendUpdateFailure(res, 'Lead', updated);

    return res.json({
      success: true,
      message: 'Lead converted to Customer',
      data: { customer, lead: updated.data },
    });
  }

  const lead = store.leads.find((l) => l.id === id);
  if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

  lead.status = 'converted';
  const newCustomer = {
    id: `cust_${Date.now()}`,
    name: lead.contact_name,
    company_name: lead.company_name,
    email: lead.email,
    phone: lead.phone,
    designation: lead.designation || '',
    contact_name_2: lead.contact_name_2 || '',
    contact_number_2: lead.contact_number_2 || '',
    designation_2: lead.designation_2 || '',
    branch: lead.branch,
    created_at: new Date().toISOString()
  };
  store.customers.unshift(newCustomer);

  return res.json({ success: true, message: 'Lead converted to Customer', data: { customer: newCustomer, lead } });
});

const COMPLETED_TAG_RE = /\s*\[COMPLETED:([^\]]*)\]/i;

function parseActivityRow(row) {
  if (!row) return row;
  const rawBody = String(row.body || '');
  const tagMatch = COMPLETED_TAG_RE.exec(rawBody);
  const cleanBody = rawBody.replace(COMPLETED_TAG_RE, '').trim();
  const isCompleted = row.is_completed === true || Boolean(row.completed_at) || Boolean(tagMatch);
  const completedAt = row.completed_at || (tagMatch && tagMatch[1] ? tagMatch[1] : null);
  let createdBy = row.created_by;
  if (!createdBy || isUUID(createdBy)) {
    const loggedBy = /^Logged by\s+(.+)$/i.exec(cleanBody);
    if (loggedBy) createdBy = loggedBy[1].trim();
  }
  return {
    ...row,
    description: row.description || row.summary || '',
    body: cleanBody || null,
    created_by: createdBy || 'User',
    is_completed: isCompleted,
    completed_at: completedAt,
  };
}

function withCompletionInBody(body, isCompleted, completedAt) {
  const clean = String(body || '').replace(COMPLETED_TAG_RE, '').trim();
  if (!isCompleted) return clean || null;
  const stamp = completedAt || new Date().toISOString();
  return clean ? `${clean} [COMPLETED:${stamp}]` : `[COMPLETED:${stamp}]`;
}

function isMissingColumnError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return code === 'PGRST204' || code === '42703' || /Could not find the '.+' column/i.test(msg);
}

// GET /api/leads/:id/activities - Get lead activities
router.get('/:id/activities', async (req, res) => {
  const { id } = req.params;
  let list = [];

  if (supabase) {
    try {
      const { data: actData, error: actErr } = await supabase
        .from('activities')
        .select('*')
        .eq('lead_id', id)
        .order('occurred_at', { ascending: false });
      if (actErr) console.warn('[Activities Query Warning]:', actErr.message);

      if (actData && actData.length > 0) {
        list = actData.map(parseActivityRow);
        return res.json({ success: true, data: list });
      }

      // Auto-generated timeline when no explicit activities exist yet (scoped queries only)
      const [{ data: lead }, { data: leadTasks }] = await Promise.all([
        supabase.from('leads').select('id, source, requirement, captured_by, owner_name, stage, created_at').eq('id', id).maybeSingle(),
        supabase.from('tasks').select('id, title, priority, status, assigned_user_name, created_at').eq('lead_id', id),
      ]);

      if (lead) {
        list.push({
          id: `act_intake_${lead.id}`,
          lead_id: lead.id,
          type: 'lead_created',
          description: `Lead captured via ${(lead.source || 'website').toUpperCase()} - ${lead.requirement || 'Initial Inquiry'}`,
          created_by: lead.captured_by || 'System',
          created_at: lead.created_at || new Date().toISOString(),
          is_completed: false,
          completed_at: null,
        });

        if (lead.stage && lead.stage !== 'new') {
          list.push({
            id: `act_stage_${lead.id}`,
            lead_id: lead.id,
            type: 'stage_changed',
            description: `Lead stage updated to ${lead.stage.replace(/_/g, ' ').toUpperCase()}`,
            created_by: lead.owner_name || 'System',
            created_at: lead.created_at || new Date().toISOString(),
            is_completed: false,
            completed_at: null,
          });
        }

        (leadTasks || []).forEach((t) => {
          const done = ['done', 'completed'].includes(String(t.status || '').toLowerCase());
          list.push({
            id: `act_task_${t.id}`,
            lead_id: lead.id,
            type: 'task',
            description: `Task scheduled: ${t.title} (Priority: ${(t.priority || 'medium').toUpperCase()}, Status: ${(t.status || 'open').toUpperCase()})`,
            created_by: t.assigned_user_name || 'System',
            created_at: t.created_at || new Date().toISOString(),
            is_completed: done,
            completed_at: done ? (t.completed_at || t.created_at || null) : null,
          });
        });
      }

      return res.json({ success: true, data: list });
    } catch (e) {
      console.error('[Activities Supabase Error]:', e);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load activities' });
      }
    }
  }

  // Fallback to store
  const leadActivities = (store.activities || []).filter((a) => a.lead_id === id);
  const leadObj = (store.leads || []).find((l) => l.id === id);

  if (leadActivities.length > 0) {
    return res.json({ success: true, data: leadActivities.map(parseActivityRow) });
  }

  if (leadObj) {
    const autoList = [
      {
        id: `act_intake_${leadObj.id}`,
        lead_id: leadObj.id,
        type: 'lead_created',
        description: `Lead captured via ${(leadObj.source || 'website').toUpperCase()} - ${leadObj.requirement || 'Initial Inquiry'}`,
        created_by: leadObj.captured_by || 'System',
        created_at: leadObj.created_at || new Date().toISOString(),
        is_completed: false,
        completed_at: null,
      }
    ];

    if (leadObj.stage && leadObj.stage !== 'new') {
      autoList.push({
        id: `act_stage_${leadObj.id}`,
        lead_id: leadObj.id,
        type: 'stage_changed',
        description: `Lead stage updated to ${leadObj.stage.replace(/_/g, ' ').toUpperCase()}`,
        created_by: leadObj.owner_name || 'System',
        created_at: leadObj.created_at || new Date().toISOString(),
        is_completed: false,
        completed_at: null,
      });
    }

    const tasks = (store.tasks || []).filter((t) => t.lead_id === id || (t.related_to_title && t.related_to_title.includes(leadObj.company_name || leadObj.contact_name)));
    tasks.forEach((t) => {
      const done = ['done', 'completed'].includes(String(t.status || '').toLowerCase());
      autoList.push({
        id: `act_task_${t.id}`,
        lead_id: leadObj.id,
        type: 'task',
        description: `Task scheduled: ${t.title} (Priority: ${(t.priority || 'medium').toUpperCase()}, Status: ${(t.status || 'open').toUpperCase()})`,
        created_by: t.assigned_user_name || 'System',
        created_at: t.created_at || new Date().toISOString(),
        is_completed: done,
        completed_at: done ? (t.completed_at || t.created_at || null) : null,
      });
    });

    return res.json({ success: true, data: autoList });
  }

  return res.json({ success: true, data: [] });
});

async function insertSupabaseActivity(leadId, { type, description, createdBy, isCompleted, completedAt, occurredAt }) {
  const { data: lead } = await supabase.from('leads').select('branch_id, branch').eq('id', leadId).maybeSingle();
  if (!lead) return { notFound: true };

  const stamp = isCompleted ? (completedAt || new Date().toISOString()) : null;
  const baseBody = createdBy ? `Logged by ${createdBy}` : null;
  const row = {
    branch_id: await resolveBranchId(supabase, lead.branch_id || lead.branch),
    lead_id: leadId,
    type: normalizeActivityType(type),
    summary: description || type || 'Activity',
    body: baseBody,
    occurred_at: occurredAt || new Date().toISOString(),
  };
  if (isCompleted) {
    row.is_completed = true;
    row.completed_at = stamp;
  }

  let { data, error } = await supabase.from('activities').insert([row]).select().single();
  if (error && isMissingColumnError(error)) {
    const fallbackRow = { ...row };
    delete fallbackRow.is_completed;
    delete fallbackRow.completed_at;
    fallbackRow.body = withCompletionInBody(baseBody, Boolean(isCompleted), stamp);
    ({ data, error } = await supabase.from('activities').insert([fallbackRow]).select().single());
  }
  if (error) return { error };
  return { data: parseActivityRow({ ...data, created_by: createdBy || data.created_by }) };
}

// POST /api/leads/:id/activities - Add lead activity
router.post('/:id/activities', async (req, res) => {
  const { id } = req.params;
  const { type, description, created_by, is_completed } = req.body || {};
  const isCompleted = is_completed === true || String(is_completed).toLowerCase() === 'true';
  const nowIso = new Date().toISOString();
  const actorName = created_by || (req.user && req.user.id ? await resolveActorName(req.user.id) : '') || 'User';

  const newActivity = {
    id: `act_${Date.now()}`,
    lead_id: id,
    type: type || 'note',
    description,
    created_by: actorName,
    created_at: nowIso,
    is_completed: isCompleted,
    completed_at: isCompleted ? nowIso : null,
  };

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Lead not found' });
    try {
      const result = await insertSupabaseActivity(id, {
        type,
        description,
        createdBy: actorName,
        isCompleted,
        completedAt: isCompleted ? nowIso : null,
        occurredAt: nowIso,
      });
      if (result.notFound) return res.status(404).json({ success: false, message: 'Lead not found' });
      if (!result.error && result.data) {
        return res.status(201).json({
          success: true,
          message: 'Activity logged',
          data: result.data,
        });
      }
      console.error('[Supabase Activity Insert Error]:', result.error && result.error.code, result.error && result.error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to log activity' });
      }
    } catch (e) {
      console.error('[Supabase Activity Insert Error]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to log activity' });
      }
    }
  }

  store.activities.unshift(newActivity);
  return res.status(201).json({ success: true, message: 'Activity logged', data: newActivity });
});

// PUT / PATCH /api/leads/:id/activities/:activityId - Update or mark complete a lead activity
async function updateLeadActivityHandler(req, res) {
  const { id, activityId } = req.params;
  const { type, description, is_completed, created_by } = req.body || {};
  const hasCompletion = is_completed !== undefined;
  const completedBool = is_completed === true || String(is_completed).toLowerCase() === 'true';
  const completedStamp = completedBool ? new Date().toISOString() : null;

  if (supabase) {
    if (!isUUID(id)) {
      return res.status(404).json({ success: false, message: 'Activity not found' });
    }
    try {
      // Synthetic auto-generated activity (e.g. act_intake_<leadId>): persist it as a real row so edits/completion work.
      if (!isUUID(activityId)) {
        if (!/^act_(intake|stage|task)_/.test(String(activityId))) {
          return res.status(404).json({ success: false, message: 'Activity not found' });
        }
        const actorName = created_by || (req.user && req.user.id ? await resolveActorName(req.user.id) : '') || 'User';
        const result = await insertSupabaseActivity(id, {
          type: type || 'note',
          description: description || 'Lead activity',
          createdBy: actorName,
          isCompleted: hasCompletion ? completedBool : false,
          completedAt: completedStamp,
        });
        if (result.notFound) return res.status(404).json({ success: false, message: 'Lead not found' });
        if (result.error || !result.data) {
          console.error('[Supabase Activity Materialize Error]:', result.error && result.error.message);
          return res.status(500).json({ success: false, message: 'Failed to update activity' });
        }
        return res.json({
          success: true,
          message: 'Activity updated',
          data: result.data,
        });
      }

      const { data: existing, error: fetchErr } = await supabase
        .from('activities')
        .select('*')
        .eq('id', activityId)
        .eq('lead_id', id)
        .maybeSingle();
      if (fetchErr) {
        console.error('[Supabase Activity Fetch Error]:', fetchErr.code, fetchErr.message);
        return res.status(500).json({ success: false, message: 'Failed to update activity' });
      }
      if (!existing) return res.status(404).json({ success: false, message: 'Activity not found' });

      const updateData = {};
      if (type) updateData.type = normalizeActivityType(type);
      if (description !== undefined && String(description).trim()) updateData.summary = String(description).trim();
      if (hasCompletion) {
        updateData.is_completed = completedBool;
        updateData.completed_at = completedStamp;
      }

      let { data, error } = await supabase
        .from('activities')
        .update(updateData)
        .eq('id', activityId)
        .eq('lead_id', id)
        .select()
        .maybeSingle();

      if (error && hasCompletion && isMissingColumnError(error)) {
        const fallbackUpdate = { ...updateData };
        delete fallbackUpdate.is_completed;
        delete fallbackUpdate.completed_at;
        fallbackUpdate.body = withCompletionInBody(existing.body, completedBool, completedStamp);
        ({ data, error } = await supabase
          .from('activities')
          .update(fallbackUpdate)
          .eq('id', activityId)
          .eq('lead_id', id)
          .select()
          .maybeSingle());
      }

      if (error) {
        console.error('[Supabase Activity Update Error]:', error.code, error.message);
        return res.status(500).json({ success: false, message: 'Failed to update activity' });
      }
      if (!data) return res.status(404).json({ success: false, message: 'Activity not found' });
      return res.json({
        success: true,
        message: 'Activity updated',
        data: parseActivityRow(data),
      });
    } catch (e) {
      console.error('[Supabase Activity Update Error]:', e.message);
      return res.status(500).json({ success: false, message: 'Failed to update activity' });
    }
  }

  const act = (store.activities || []).find((a) => a.id === activityId && a.lead_id === id);
  if (!act) return res.status(404).json({ success: false, message: 'Activity not found' });
  if (type) act.type = type;
  if (description) act.description = description;
  if (hasCompletion) {
    act.is_completed = completedBool;
    act.completed_at = completedStamp;
  }
  return res.json({ success: true, message: 'Activity updated', data: parseActivityRow(act) });
}

router.put('/:id/activities/:activityId', updateLeadActivityHandler);
router.patch('/:id/activities/:activityId', updateLeadActivityHandler);

// DELETE /api/leads/:id/activities/:activityId - Delete lead activity
router.delete('/:id/activities/:activityId', async (req, res) => {
  const { id, activityId } = req.params;
  if (supabase) {
    if (!isUUID(id) || !isUUID(activityId)) {
      return res.status(404).json({ success: false, message: 'Activity not found' });
    }
    try {
      const { data, error } = await supabase
        .from('activities')
        .delete()
        .eq('id', activityId)
        .eq('lead_id', id)
        .select('id');
      if (error) {
        console.error('[Supabase Activity Delete Error]:', error.code, error.message);
        return res.status(500).json({ success: false, message: 'Failed to delete activity' });
      }
      if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'Activity not found' });
      return res.json({ success: true, message: 'Activity deleted' });
    } catch (e) {
      console.error('[Supabase Activity Delete Error]:', e.message);
      return res.status(500).json({ success: false, message: 'Failed to delete activity' });
    }
  }

  const index = (store.activities || []).findIndex((a) => a.id === activityId && a.lead_id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Activity not found' });
  store.activities.splice(index, 1);
  return res.json({ success: true, message: 'Activity deleted' });
});

// DELETE /api/leads/:id - Delete lead
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  // Admin: any lead. Everyone else: only leads they created, matched by user id (never by name).
  if (req.user.role !== 'admin') {
    let ownerId = null;
    if (supabase) {
      const { data } = await supabase.from('leads').select('*').eq('id', id).maybeSingle();
      if (!data) return res.status(404).json({ success: false, message: 'Lead not found' });
      ownerId = data.created_by || data.captured_by_user_id || null;
    } else {
      const l = store.leads.find((x) => x.id === id);
      if (!l) return res.status(404).json({ success: false, message: 'Lead not found' });
      ownerId = l.created_by || l.captured_by_user_id || null;
    }
    if (!ownerId || String(ownerId) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You can only delete leads you created' });
    }
  }

  if (supabase) {
    // Remove orphaned attachment files & rows before deleting lead.
    try {
      const { data: atts } = await supabase
        .from('attachments')
        .select('id, storage_path')
        .eq('entity_type', 'lead')
        .eq('entity_id', id);
      if (atts && atts.length > 0) {
        const paths = atts.map((a) => a.storage_path).filter(Boolean);
        if (paths.length > 0 && supabase.storage) {
          await supabase.storage.from(BUCKET).remove(paths);
        }
        await supabase.from('attachments').delete().eq('entity_type', 'lead').eq('entity_id', id);
      }
    } catch (_) {}

    for (const table of ['activities', 'tasks']) {
      try { await supabase.from(table).delete().eq('lead_id', id); } catch (_) {}
    }

    const { error } = await supabase.from('leads').delete().eq('id', id);
    if (error) {
      console.warn('[Supabase Lead Delete Error]:', error.message);
      return res.status(400).json({ success: false, message: error.message });
    }
    return res.json({ success: true, message: 'Lead deleted successfully' });
  }

  const index = store.leads.findIndex((l) => l.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Lead not found' });
  store.leads.splice(index, 1);
  return res.json({ success: true, message: 'Lead deleted successfully' });
});

module.exports = router;
