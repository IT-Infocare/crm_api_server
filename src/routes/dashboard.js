const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { branchFilterValues, sameBranch, resolveScopedReadBranch } = require('../utils/branchScope');
const { resolveBranchId, getBranches, isMockFallbackEnabled } = require('../utils/normalize');

const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

// Force branch_sales to only inspect their assigned branch(es)' dashboard metrics.
router.use((req, res, next) => {
  if (!isBranchSales(req)) return next();
  if (!req.user.branch) return res.status(403).json({ success: false, message: 'No branch assigned to your account' });
  req.query.branch = resolveScopedReadBranch(req.user.branch, req.query.branch);
  next();
});

function summarizeData(leadsList, custCount, quotesList, tasksList) {
  const now = new Date();
  const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const newLeadsThisWeek = leadsList.filter((l) => {
    if (!l.created_at) return false;
    const d = new Date(l.created_at);
    return !isNaN(d.getTime()) && d >= oneWeekAgo;
  }).length;

  const newLeadsLastWeek = leadsList.filter((l) => {
    if (!l.created_at) return false;
    const d = new Date(l.created_at);
    return !isNaN(d.getTime()) && d >= twoWeeksAgo && d < oneWeekAgo;
  }).length;

  let newLeadsSubtitle = '';
  if (newLeadsThisWeek > 0 && newLeadsLastWeek > 0) {
    const diff = Math.round(((newLeadsThisWeek - newLeadsLastWeek) / newLeadsLastWeek) * 100);
    newLeadsSubtitle = (diff >= 0 ? `+${diff}%` : `${diff}%`) + ' from last week';
  } else if (newLeadsThisWeek > 0) {
    newLeadsSubtitle = `${newLeadsThisWeek} new this week`;
  } else {
    newLeadsSubtitle = `${leadsList.length} total active ${leadsList.length === 1 ? 'lead' : 'leads'}`;
  }

  const openDealsList = leadsList.filter((l) => {
    const status = (l.status || '').toLowerCase();
    const stage = (l.stage || '').toLowerCase();
    return status !== 'converted' && status !== 'disqualified' && stage !== 'lost' && stage !== 'closed_lost';
  });

  const openDealsCount = openDealsList.length;
  const openPipelineValue = openDealsList.reduce((acc, l) => acc + (parseFloat(l.estimated_value) || 0), 0);
  const openPipelineSubtitle = openDealsCount === 0
    ? 'No open deals'
    : `Across ${openDealsCount} open ${openDealsCount === 1 ? 'deal' : 'deals'}`;

  const pendingQuotesList = quotesList.filter((q) => {
    const s = (q.status || '').toLowerCase();
    return s === 'sent' || s === 'pending_approval' || s === 'draft' || s === 'pending';
  });
  const quotesAwaitingReply = pendingQuotesList.length || leadsList.filter((l) => {
    const st = (l.stage || '').toLowerCase();
    return st === 'quotation_sent' || st === 'proposal';
  }).length;

  const quotesSubtitle = quotesAwaitingReply === 0
    ? 'All quotations up to date'
    : `${quotesAwaitingReply} require follow-up`;

  const followUpsDue = tasksList.length;
  const followUpsSubtitle = followUpsDue === 0
    ? 'All follow-ups completed'
    : `${followUpsDue} action required today`;

  const sourcesMap = {};
  leadsList.forEach((l) => {
    const src = (l.source || 'website').toLowerCase();
    sourcesMap[src] = (sourcesMap[src] || 0) + 1;
  });

  return {
    summary: {
      new_leads_this_week: newLeadsThisWeek,
      open_pipeline_value: openPipelineValue,
      quotes_awaiting_reply: quotesAwaitingReply,
      follow_ups_due: followUpsDue,
      total_leads: leadsList.length,
      total_customers: custCount,
      open_deals_count: openDealsCount,
      pipeline_value: openPipelineValue,
      total_quotations: quotesList.length,
      currency: 'AED',
      new_leads_subtitle: newLeadsSubtitle,
      open_pipeline_subtitle: openPipelineSubtitle,
      quotes_subtitle: quotesSubtitle,
      follow_ups_subtitle: followUpsSubtitle,
    },
    leads_by_source: sourcesMap,
    follow_ups: tasksList,
    briefing: {
      greeting: 'Good Morning',
      ai_summary: followUpsDue > 0
        ? `You have ${followUpsDue} pending task${followUpsDue > 1 ? 's' : ''} and ${openDealsCount} active deal${openDealsCount > 1 ? 's' : ''} in your pipeline.`
        : `All tasks are up to date with ${openDealsCount} active deal${openDealsCount > 1 ? 's' : ''} in pipeline.`,
      urgent_leads_count: Math.min(openDealsCount, 2),
      pending_approvals_count: quotesAwaitingReply,
    },
  };
}

async function loadDashboardData(branch) {
  const branchFilters = branchFilterValues(branch);

  if (supabase) {
    const branchId = branchFilters ? await resolveBranchId(supabase, branch) : null;

    let leadsQuery = supabase.from('leads').select('id, estimated_value, status, stage, source, branch, created_at');
    if (branchFilters) leadsQuery = leadsQuery.in('branch', branchFilters);

    let custQuery = supabase.from('customers').select('id', { count: 'exact', head: true });
    if (branchFilters) custQuery = custQuery.in('branch', branchFilters);

    let quoteQuery = supabase.from('quotations').select('id, status, branch_id');
    if (branchId) quoteQuery = quoteQuery.eq('branch_id', branchId);

    // Supabase tasks store status as 'open' | 'done' | 'cancelled' (legacy mock uses 'pending' | 'completed').
    let taskQuery = supabase.from('tasks').select('*').in('status', ['open', 'pending']);
    if (branchId) taskQuery = taskQuery.eq('branch_id', branchId);

    const [leadsRes, custRes, quotesRes, tasksRes] = await Promise.all([
      leadsQuery, custQuery, quoteQuery, taskQuery,
    ]);

    const firstErr = leadsRes.error || custRes.error || quotesRes.error || tasksRes.error;
    if (!firstErr) {
      return {
        data: summarizeData(
          leadsRes.data || [],
          custRes.count || 0,
          quotesRes.data || [],
          tasksRes.data || []
        ),
        error: null,
      };
    }

    console.error('[Dashboard Supabase Error]:', firstErr.message);
    if (!isMockFallbackEnabled()) {
      return { data: null, error: firstErr };
    }
  }

  let leadsList = store.leads || [];
  let custList = store.customers || [];
  let quotesList = store.quotations || [];
  let tasksList = (store.tasks || []).filter((t) => ['open', 'pending'].includes(String(t.status || '').toLowerCase()));
  if (branchFilters) {
    leadsList = leadsList.filter((l) => sameBranch(l.branch, branch));
    custList = custList.filter((c) => sameBranch(c.branch, branch));
    quotesList = quotesList.filter((q) => sameBranch(q.branch, branch));
    tasksList = tasksList.filter((t) => sameBranch(t.branch || t.location, branch));
  }
  return {
    data: summarizeData(leadsList, custList.length, quotesList, tasksList),
    error: null,
  };
}

// GET /api/dashboard/overview or /api/dashboard
const getOverviewHandler = async (req, res) => {
  const { data, error } = await loadDashboardData(req.query.branch);
  if (error) return res.status(500).json({ success: false, message: 'Failed to load dashboard overview' });
  return res.json({ success: true, data });
};

router.get('/overview', getOverviewHandler);
router.get('/', getOverviewHandler);

// GET /api/dashboard/summary
router.get('/summary', async (req, res) => {
  const { data, error } = await loadDashboardData(req.query.branch);
  if (error) return res.status(500).json({ success: false, message: 'Failed to load dashboard summary' });
  return res.json({ success: true, data: data.summary });
});

// GET /api/dashboard/leads-by-source
router.get('/leads-by-source', async (req, res) => {
  const { branch } = req.query;
  const branchFilters = branchFilterValues(branch);

  if (supabase) {
    try {
      let query = supabase.from('leads').select('source, branch');
      if (branchFilters) query = query.in('branch', branchFilters);
      const { data, error } = await query;
      if (!error) {
        const sourcesMap = {};
        (data || []).forEach((l) => {
          const src = (l.source || 'website').toLowerCase();
          sourcesMap[src] = (sourcesMap[src] || 0) + 1;
        });
        return res.json({ success: true, data: sourcesMap });
      }
      console.error('[Dashboard Leads-By-Source Error]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load leads by source' });
      }
    } catch (e) {
      console.error('[Dashboard Leads-By-Source Error]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load leads by source' });
      }
    }
  }

  let leads = store.leads || [];
  if (branchFilters) leads = leads.filter((l) => sameBranch(l.branch, branch));
  const sourcesMap = {};
  leads.forEach((l) => {
    const src = (l.source || 'website').toLowerCase();
    sourcesMap[src] = (sourcesMap[src] || 0) + 1;
  });
  return res.json({ success: true, data: sourcesMap });
});

const normText = (v) => String(v || '').trim().toLowerCase();

async function resolveUserIdentity(req) {
  const userId = req.user && req.user.id ? String(req.user.id) : null;
  const names = new Set();
  if (!userId) return { id: null, names };

  if (supabase) {
    try {
      const { data } = await supabase
        .from('users')
        .select('id, name, username, email')
        .eq('id', userId)
        .maybeSingle();
      if (data) {
        for (const v of [data.name, data.username, data.email]) {
          if (normText(v)) names.add(normText(v));
        }
      }
    } catch (_) { /* non-fatal */ }
  } else {
    const u = (store.users || []).find((x) => String(x.id) === userId);
    if (u) {
      for (const v of [u.name, u.username, u.email]) {
        if (normText(v)) names.add(normText(v));
      }
    }
  }
  return { id: userId, names };
}

function taskBelongsToUser(t, identity) {
  if (!identity.id) return false;
  const assigneeId = t.assignee_id || t.assigned_user_id;
  if (assigneeId) return String(assigneeId) === identity.id;
  if (normText(t.assigned_user_name) && identity.names.has(normText(t.assigned_user_name))) {
    return true;
  }
  if (t.created_by && String(t.created_by) === identity.id) return true;
  return false;
}

function leadBelongsToUser(l, identity) {
  if (!identity.id) return false;
  if (l.owner_id) return String(l.owner_id) === identity.id;

  const ownerName = normText(l.owner_name);
  if (ownerName && ownerName !== 'unassigned') {
    return identity.names.has(ownerName);
  }

  if (l.captured_by_user_id || l.created_by) {
    return String(l.captured_by_user_id || '') === identity.id
      || String(l.created_by || '') === identity.id;
  }

  const capturedBy = normText(l.captured_by);
  if (capturedBy && identity.names.has(capturedBy)) return true;
  return false;
}

async function expandBranchFilters(branch) {
  const base = branchFilterValues(branch);
  if (!base) return null;
  if (!supabase) return base;
  const expanded = new Set(base);
  try {
    const allBranches = await getBranches(supabase);
    for (const b of allBranches) {
      if ([b.code, b.name, b.short_name, b.city].some((v) => v && sameBranch(v, branch))) {
        for (const v of [b.code, b.name, b.short_name, b.city]) {
          if (v && String(v).trim()) expanded.add(String(v).trim());
        }
      }
    }
  } catch (_) { /* non-fatal */ }
  return [...expanded];
}

// GET /api/dashboard/follow-ups?tz_offset_minutes=240&limit=100&mine=true
// Buckets open tasks (tasks.due_at) and lead follow-ups (leads.next_follow_up_at)
// into overdue / today / upcoming, based on the caller's day (default UTC+4),
// sorted in ascending date & time order.
router.get('/follow-ups', async (req, res) => {
  const { branch } = req.query;
  const mineOnly = ['true', '1', 'yes'].includes(normText(req.query.mine))
    || normText(req.query.scope) === 'mine';
  const branchFilters = await expandBranchFilters(branch);
  let tz = parseInt(req.query.tz_offset_minutes, 10);
  if (isNaN(tz) || tz < -840 || tz > 840) tz = 240;
  let limit = parseInt(req.query.limit, 10);
  if (isNaN(limit) || limit < 1) limit = 100;
  limit = Math.min(limit, 500);

  const identity = mineOnly ? await resolveUserIdentity(req) : null;

  const now = new Date();
  const local = new Date(now.getTime() + tz * 60000);
  const startOfDay = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - tz * 60000);
  const endOfDay = new Date(startOfDay.getTime() + 86400000);

  const items = [];
  const taskItem = (t) => ({
    kind: 'task',
    id: t.id,
    title: t.title,
    due_at: t.due_at || t.due_date || t.scheduled_at,
    type: t.task_type ? String(t.task_type).toLowerCase() : null,
    status: t.status || null,
    priority: t.priority || null,
    lead_id: t.lead_id || null,
    contact_name: t.contact_name || null,
    company_name: t.related_to_title || null,
    phone: t.phone || null,
    requirement: t.description || t.subtitle || null,
    branch: t.branch || t.location || null,
    assignee_id: t.assignee_id || t.assigned_user_id || null,
    owner_name: t.assigned_user_name || null,
  });
  const leadItem = (l) => ({
    kind: 'lead',
    id: l.id,
    title: l.company_name || l.contact_name || l.title || 'Lead',
    due_at: l.next_follow_up_at,
    type: l.next_follow_up_type || null,
    status: l.status || null,
    stage: l.stage || null,
    lead_id: l.id,
    contact_name: l.contact_name || null,
    company_name: l.company_name || null,
    phone: l.phone || l.whatsapp_number || null,
    requirement: l.requirement || l.notes || l.ai_summary || null,
    branch: l.branch || null,
    owner_id: l.owner_id || l.captured_by_user_id || l.created_by || null,
    owner_name: l.owner_name || l.captured_by || null,
  });

  const isActiveLead = (l) => {
    const status = normText(l.status);
    const stage = normText(l.stage);
    return !['converted', 'disqualified'].includes(status)
      && !['lost', 'closed_lost'].includes(stage);
  };

  if (supabase) {
    try {
      const branchId = branchFilters ? await resolveBranchId(supabase, branch) : null;
      // Fetch a slightly wider batch when filtering in-memory for a single user so we don't miss items.
      const queryLimit = mineOnly ? Math.min(limit * 3, 500) : limit;

      let tQuery = supabase.from('tasks').select('*').in('status', ['open', 'pending']).order('due_at', { ascending: true }).limit(queryLimit);
      if (branchId) tQuery = tQuery.eq('branch_id', branchId);
      const { data: tasks, error: tErr } = await tQuery;
      if (tErr) console.warn('[Follow-ups Tasks Warning]:', tErr.message);
      (tasks || [])
        .filter((t) => !mineOnly || taskBelongsToUser(t, identity))
        .forEach((t) => items.push(taskItem(t)));

      let lQuery = supabase.from('leads').select('*')
        .not('next_follow_up_at', 'is', null)
        .order('next_follow_up_at', { ascending: true })
        .limit(queryLimit);
      if (branchFilters) lQuery = lQuery.in('branch', branchFilters);
      const { data: leads, error: lErr } = await lQuery;
      if (lErr) console.warn('[Follow-ups Leads Warning]:', lErr.message);
      (leads || [])
        .filter(isActiveLead)
        .filter((l) => !mineOnly || leadBelongsToUser(l, identity))
        .forEach((l) => items.push(leadItem(l)));
    } catch (e) {
      console.warn('[Follow-ups Warning]:', e.message);
    }
  } else {
    (store.tasks || [])
      .filter((t) => ['pending', 'open'].includes(normText(t.status)))
      .filter((t) => !branchFilters || sameBranch(t.branch || t.location, branch))
      .filter((t) => !mineOnly || taskBelongsToUser(t, identity))
      .forEach((t) => items.push(taskItem(t)));
    (store.leads || [])
      .filter((l) => l.next_follow_up_at)
      .filter(isActiveLead)
      .filter((l) => !branchFilters || sameBranch(l.branch, branch))
      .filter((l) => !mineOnly || leadBelongsToUser(l, identity))
      .forEach((l) => items.push(leadItem(l)));
  }

  const out = { overdue: [], today: [], upcoming: [] };
  for (const it of items) {
    const d = new Date(it.due_at);
    if (isNaN(d.getTime())) continue;
    if (d < startOfDay) out.overdue.push(it);
    else if (d < endOfDay) out.today.push(it);
    else out.upcoming.push(it);
  }
  for (const k of Object.keys(out)) {
    out[k].sort((a, b) => new Date(a.due_at) - new Date(b.due_at));
    if (out[k].length > limit) out[k] = out[k].slice(0, limit);
  }

  return res.json({
    success: true,
    data: out,
    counts: { overdue: out.overdue.length, today: out.today.length, upcoming: out.upcoming.length },
  });
});

// GET /api/dashboard/briefing
router.get('/briefing', async (req, res) => {
  const { data, error } = await loadDashboardData(req.query.branch);
  if (error) {
    return res.json({
      success: true,
      data: { greeting: 'Good Morning', ai_summary: '', urgent_leads_count: 0, pending_approvals_count: 0 },
    });
  }
  return res.json({ success: true, data: data.briefing });
});

module.exports = router;
