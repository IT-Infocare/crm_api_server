const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, sendUpdateFailure } = require('../utils/dbUpdate');
const {
  isUUID, resolveBranchId, branchNameFor, isMockFallbackEnabled,
} = require('../utils/normalize');
const { sameBranch, resolveScopedWriteBranch, resolveScopedReadBranch } = require('../utils/branchScope');
const { parseTimestamp } = require('../utils/validators');

const isBranchSales = (req) => req.user && req.user.role === 'branch_sales';

function normalizeTaskStatus(status) {
  const st = String(status || '').trim().toLowerCase();
  if (['done', 'completed'].includes(st)) return 'done';
  if (st === 'cancelled' || st === 'canceled') return 'cancelled';
  if (['open', 'pending'].includes(st)) return 'open';
  return null;
}

// Enforce branch scoping for branch_sales.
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

router.param('id', async (req, res, next, id) => {
  if (!isBranchSales(req) || !supabase || !isUUID(id)) return next();
  const { data } = await supabase.from('tasks').select('branch_id').eq('id', id).maybeSingle();
  if (data && data.branch_id) {
    const bName = await branchNameFor(supabase, data.branch_id);
    if (!sameBranch(bName, req.user.branch)) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }
  }
  next();
});

async function enrichTasks(rows) {
  if (!supabase || !Array.isArray(rows) || rows.length === 0) return rows || [];
  const leadIds = [...new Set(rows.map((r) => r.lead_id).filter(isUUID))];
  const userIds = [...new Set(rows.map((r) => r.assignee_id || r.assigned_user_id).filter(isUUID))];

  const leadMap = {};
  const userMap = {};

  await Promise.all([
    (async () => {
      if (leadIds.length === 0) return;
      try {
        const { data } = await supabase
          .from('leads')
          .select('id, company_name, contact_name')
          .in('id', leadIds);
        for (const l of data || []) {
          leadMap[l.id] = String(l.company_name || '').trim() || String(l.contact_name || '').trim() || '';
        }
      } catch (_) {}
    })(),
    (async () => {
      if (userIds.length === 0) return;
      try {
        const { data } = await supabase
          .from('users')
          .select('id, name, username')
          .in('id', userIds);
        for (const u of data || []) {
          userMap[u.id] = String(u.name || u.username || '').trim();
        }
      } catch (_) {}
      const missing = userIds.filter((id) => !userMap[id]);
      if (missing.length > 0) {
        try {
          const { data } = await supabase
            .from('profiles')
            .select('id, full_name, name, email')
            .in('id', missing);
          for (const p of data || []) {
            userMap[p.id] = String(p.full_name || p.name || p.email || '').trim();
          }
        } catch (_) {}
      }
    })(),
  ]);

  return rows.map((r) => {
    const assigneeId = r.assignee_id || r.assigned_user_id || '';
    return {
      ...r,
      related_to_title: r.related_to_title || (r.lead_id && leadMap[r.lead_id]) || null,
      assigned_user_id: r.assigned_user_id || assigneeId,
      assigned_user_name: r.assigned_user_name || (assigneeId && userMap[assigneeId]) || 'Unassigned',
    };
  });
}

// GET /api/tasks - List tasks
router.get('/', async (req, res) => {
  const { status, priority, lead_id, branch, page, limit } = req.query;

  if (supabase) {
    try {
      const stLower = String(status || '').trim().toLowerCase();
      // Supabase task_status enum supports 'open' | 'done' | 'cancelled' (no 'in_progress').
      if (stLower === 'in_progress') {
        return res.json({ success: true, data: [] });
      }

      let query = supabase.from('tasks').select('*').order('due_at', { ascending: true });
      if (stLower && stLower !== 'all') {
        if (stLower === 'overdue') {
          query = query.eq('status', 'open').lt('due_at', new Date().toISOString());
        } else {
          const mapped = normalizeTaskStatus(stLower);
          if (mapped) {
            query = query.eq('status', mapped);
          } else {
            return res.json({ success: true, data: [] });
          }
        }
      }
      if (lead_id && isUUID(lead_id)) {
        query = query.eq('lead_id', lead_id);
      }
      if (branch && branch !== 'All') {
        const bId = await resolveBranchId(supabase, branch);
        if (bId) query = query.eq('branch_id', bId);
      }
      if (page || limit) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        query = query.range((pageNum - 1) * limitNum, pageNum * limitNum - 1);
      }

      const { data, error } = await query;
      if (!error) {
        let rows = data || [];
        if (priority && priority !== 'All') {
          rows = rows.filter((t) => !t.priority || String(t.priority).toLowerCase() === priority.toLowerCase());
        }
        return res.json({ success: true, data: await enrichTasks(rows) });
      }
      console.warn('[Supabase Tasks Query Warning]:', error.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load tasks' });
      }
    } catch (e) {
      console.warn('[Supabase Tasks Query Warning]:', e.message);
      if (!isMockFallbackEnabled()) {
        return res.status(500).json({ success: false, message: 'Failed to load tasks' });
      }
    }
  }

  let list = [...store.tasks];
  const stLower = String(status || '').trim().toLowerCase();
  if (stLower && stLower !== 'all') {
    if (stLower === 'overdue') {
      const now = Date.now();
      list = list.filter((t) => !['done', 'completed', 'cancelled'].includes(String(t.status || '').toLowerCase()) && new Date(t.due_at || t.due_date).getTime() < now);
    } else if (stLower === 'pending' || stLower === 'open') {
      list = list.filter((t) => ['pending', 'open'].includes(String(t.status || '').toLowerCase()));
    } else if (stLower === 'completed' || stLower === 'done') {
      list = list.filter((t) => ['completed', 'done'].includes(String(t.status || '').toLowerCase()));
    } else {
      list = list.filter((t) => String(t.status || '').toLowerCase() === stLower);
    }
  }
  if (priority && priority !== 'All') list = list.filter((t) => (t.priority || '').toLowerCase() === priority.toLowerCase());
  if (lead_id) list = list.filter((t) => t.lead_id === lead_id);
  if (branch && branch !== 'All') {
    list = list.filter((t) => sameBranch(t.branch || t.location, branch));
  }

  return res.json({ success: true, data: list });
});

// GET /api/tasks/:id - Task details
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Task not found' });
    try {
      const { data, error } = await supabase.from('tasks').select('*').eq('id', id).maybeSingle();
      if (error) {
        console.error('[Supabase Task Detail Error]:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to load task' });
      }
      if (!data) return res.status(404).json({ success: false, message: 'Task not found' });
      return res.json({ success: true, data });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Failed to load task' });
    }
  }

  const task = store.tasks.find((t) => t.id === id);
  if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
  return res.json({ success: true, data: task });
});

// POST /api/tasks - Create task
router.post('/', async (req, res) => {
  const payload = req.body || {};
  const taskId = payload.id || 'tsk_' + Date.now();
  const newTask = {
    id: taskId,
    title: payload.title || 'Untitled Task',
    subtitle: payload.subtitle || '',
    task_type: payload.task_type || payload.taskType || 'Visit',
    time_label: payload.time_label || payload.timeLabel || 'Today',
    contact_name: payload.contact_name || payload.contactName || '',
    phone: payload.phone || '',
    location: payload.location || 'Dubai, UAE',
    description: payload.description || payload.subtitle || '',
    lead_id: payload.lead_id,
    customer_id: payload.customer_id,
    related_to_title: payload.related_to_title || payload.title || '',
    assigned_user_id: payload.assigned_user_id || (req.user && req.user.id) || 'usr_1001',
    assigned_user_name: payload.assigned_user_name || '',
    due_date: payload.due_at || payload.due_date || payload.scheduled_at || new Date(Date.now() + 86400000).toISOString(),
    scheduled_at: payload.scheduled_at || new Date().toISOString(),
    priority: payload.priority || 'medium',
    status: payload.status || 'pending',
    is_completed: payload.is_completed || false,
    created_at: payload.created_at || new Date().toISOString()
  };

  if (supabase) {
    const assigneeId = [payload.assignee_id, payload.assigned_user_id, req.user && req.user.id].find(isUUID);
    if (!assigneeId) {
      if (!isMockFallbackEnabled()) {
        return res.status(400).json({ success: false, message: 'assignee_id (valid user UUID) is required' });
      }
      console.warn('[Supabase Task Insert Skipped]: no assignee_id (profiles user UUID) supplied; saved locally only');
    } else {
      try {
        // Resolve an assignee_id compatible with public.tasks.assignee_id (legacy FK points to public.profiles).
        let effectiveAssigneeId = assigneeId;
        let hasProfilesMatch = true;
        try {
          const { data: profCheck } = await supabase
            .from('profiles')
            .select('id')
            .eq('id', effectiveAssigneeId)
            .maybeSingle();
          if (!profCheck || !profCheck.id) {
            hasProfilesMatch = false;
            const { data: usr } = await supabase
              .from('users')
              .select('email, name')
              .eq('id', effectiveAssigneeId)
              .maybeSingle();
            if (usr && usr.email) {
              const { data: profByEmail } = await supabase
                .from('profiles')
                .select('id')
                .ilike('email', usr.email)
                .maybeSingle();
              if (profByEmail && profByEmail.id) {
                effectiveAssigneeId = profByEmail.id;
                hasProfilesMatch = true;
              }
            }
          }
        } catch (_) {
          // If profiles lookup isn't supported in this environment, proceed with assigneeId.
        }

        const mappedStatus = newTask.is_completed ? 'done' : (normalizeTaskStatus(newTask.status) || 'open');
        const sanitized = {
          branch_id: await resolveBranchId(supabase, payload.branch_id || payload.branch || newTask.location),
          title: newTask.title,
          due_at: newTask.due_date,
          status: mappedStatus,
          assignee_id: effectiveAssigneeId,
        };
        if (isUUID(newTask.lead_id)) sanitized.lead_id = newTask.lead_id;
        let { data, error } = await supabase.from('tasks').insert([sanitized]).select().single();

        // If tasks_assignee_id_fkey fails because the user only exists in public.users (not public.profiles),
        // retry with assignee_id = null (works once nullable migration is applied), or fall back to an existing profile.
        if (error && error.code === '23503' && String(error.message || '').includes('tasks_assignee_id_fkey')) {
          const nullAttempt = { ...sanitized, assignee_id: null };
          ({ data, error } = await supabase.from('tasks').insert([nullAttempt]).select().single());
          if (error && ['23502', '23503'].includes(error.code) && !hasProfilesMatch) {
            const { data: anyProf } = await supabase.from('profiles').select('id').limit(1);
            if (anyProf && anyProf[0] && anyProf[0].id) {
              const fallbackAttempt = { ...sanitized, assignee_id: anyProf[0].id };
              ({ data, error } = await supabase.from('tasks').insert([fallbackAttempt]).select().single());
            }
          }
        }

        if (!error && data) {
          const [enriched] = await enrichTasks([data]);
          return res.status(201).json({
            success: true,
            message: 'Task created successfully',
            data: {
              ...enriched,
              related_to_title: enriched.related_to_title || newTask.related_to_title || null,
              assigned_user_name: (enriched.assigned_user_name && enriched.assigned_user_name !== 'Unassigned')
                ? enriched.assigned_user_name
                : (newTask.assigned_user_name || 'Unassigned'),
            },
          });
        }
        console.error('[Supabase Task Insert Error]:', error && error.code, error && error.message);
        if (!isMockFallbackEnabled()) {
          return res.status(500).json({ success: false, message: `Failed to create task: ${(error && error.message) || 'Database error'}` });
        }
      } catch (e) {
        console.error('[Supabase Task Insert Error]:', e.message);
        if (!isMockFallbackEnabled()) {
          return res.status(500).json({ success: false, message: `Failed to create task: ${e.message}` });
        }
      }
    }
  }

  store.tasks.unshift(newTask);
  return res.status(201).json({ success: true, message: 'Task created successfully', data: newTask });
});

// Map client task fields to tasks table columns. Returns { error } or { update }.
function buildTaskUpdate(payload) {
  const update = {};
  if (payload.title !== undefined) {
    const t = String(payload.title || '').trim();
    if (!t || t.length > 300) return { error: 'title must be 1-300 characters' };
    update.title = t;
  }
  const due = payload.due_at !== undefined ? payload.due_at : payload.due_date !== undefined ? payload.due_date : payload.scheduled_at;
  if (due !== undefined) {
    const iso = parseTimestamp(due);
    if (!iso) return { error: 'due_at must be a valid ISO-8601 date-time' };
    update.due_at = iso;
  }
  if (payload.status !== undefined || payload.is_completed !== undefined) {
    const st = String(payload.status || '').toLowerCase();
    if (payload.status !== undefined && !['open', 'pending', 'done', 'completed', 'cancelled', 'canceled'].includes(st)) {
      return { error: 'status must be one of open, pending, done, completed, cancelled' };
    }
    const done = ['done', 'completed'].includes(st) || payload.is_completed === true;
    update.status = done ? 'done' : (st === 'cancelled' || st === 'canceled') ? 'cancelled' : 'open';
    update.completed_at = done ? new Date().toISOString() : null;
  }
  if (payload.assignee_id !== undefined) {
    if (!isUUID(payload.assignee_id)) return { error: 'assignee_id must be a UUID' };
    update.assignee_id = payload.assignee_id;
  }
  if (payload.lead_id !== undefined) {
    if (payload.lead_id !== null && !isUUID(payload.lead_id)) return { error: 'lead_id must be a UUID or null' };
    update.lead_id = payload.lead_id;
  }
  update.updated_at = new Date().toISOString();
  return { update };
}

// PUT /api/tasks/:id - Update task
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Task not found' });
    const built = buildTaskUpdate(payload);
    if (built.error) return res.status(400).json({ success: false, message: built.error });
    const result = await updateRow(supabase, 'tasks', id, built.update);
    if (result.data) return res.json({ success: true, message: 'Task updated successfully', data: result.data });
    return sendUpdateFailure(res, 'Task', result);
  }

  const index = store.tasks.findIndex((t) => t.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Task not found' });
  const { id: _ignore, ...rest } = payload;
  store.tasks[index] = { ...store.tasks[index], ...rest };
  return res.json({ success: true, message: 'Task updated successfully', data: store.tasks[index] });
});

// PATCH /api/tasks/:id/status - Update task status
router.patch('/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status, is_completed } = req.body || {};

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Task not found' });
    const built = buildTaskUpdate({ status, is_completed });
    if (built.error) return res.status(400).json({ success: false, message: built.error });
    const result = await updateRow(supabase, 'tasks', id, built.update);
    if (result.data) return res.json({ success: true, message: 'Task status updated', data: result.data });
    return sendUpdateFailure(res, 'Task', result);
  }

  const task = store.tasks.find((t) => t.id === id);
  if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
  if (status) task.status = status;
  if (typeof is_completed === 'boolean') task.is_completed = is_completed;
  return res.json({ success: true, message: 'Task status updated successfully', data: task });
});

// DELETE /api/tasks/:id - Delete task
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  if (supabase) {
    if (!isUUID(id)) return res.status(404).json({ success: false, message: 'Task not found' });
    const { data, error } = await supabase.from('tasks').delete().eq('id', id).select('id');
    if (error) {
      console.error('[Task Delete Error]:', error.code, error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete task' });
    }
    if (!data || data.length === 0) return res.status(404).json({ success: false, message: 'Task not found' });
    return res.json({ success: true, message: 'Task deleted successfully' });
  }

  const index = store.tasks.findIndex((t) => t.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Task not found' });
  store.tasks.splice(index, 1);
  return res.json({ success: true, message: 'Task deleted successfully' });
});

module.exports = router;
