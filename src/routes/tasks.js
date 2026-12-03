const express = require('express');
const router = express.Router();
const store = require('../models/mockStore');
const { supabase } = require('../config/db');
const { updateRow, sendUpdateFailure } = require('../utils/dbUpdate');
const { isUUID, resolveBranchId } = require('../utils/normalize');
const { parseTimestamp } = require('../utils/validators');

// GET /api/tasks - List tasks
router.get('/', async (req, res) => {
  if (req.user && req.user.role === 'branch_sales' && req.user.branch) req.query.branch = req.user.branch;
  const { status, priority, lead_id, branch } = req.query;

  if (supabase) {
    try {
      let query = supabase.from('tasks').select('*');
      if (status) query = query.eq('status', status);
      const { data, error } = await query;
      if (!error && data && data.length > 0) {
        return res.json({ success: true, data });
      }
    } catch (e) {
      console.warn('[Supabase Tasks Query Warning]:', e.message);
    }
  }

  let list = [...store.tasks];
  if (status) list = list.filter(t => (t.status || '').toLowerCase() === status.toLowerCase());
  if (priority) list = list.filter(t => (t.priority || '').toLowerCase() === priority.toLowerCase());
  if (lead_id) list = list.filter(t => t.lead_id === lead_id);
  if (branch && branch !== 'All') {
    list = list.filter(t => (t.location || '').toLowerCase().includes(branch.toLowerCase()) || (t.branch || '').toLowerCase() === branch.toLowerCase());
  }

  return res.json({ success: true, data: list });
});

// GET /api/tasks/:id - Task details
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    try {
      const { data, error } = await supabase.from('tasks').select('*').eq('id', id).single();
      if (!error && data) return res.json({ success: true, data });
    } catch (e) {}
  }

  const task = store.tasks.find(t => t.id === id);
  if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
  return res.json({ success: true, data: task });
});

// POST /api/tasks - Create task
router.post('/', async (req, res) => {
  const payload = req.body;
  const taskId = payload.id || 'tsk_' + Date.now();
  const newTask = {
    id: taskId,
    title: payload.title || 'Untitled Task',
    subtitle: payload.subtitle || '',
    task_type: payload.task_type || payload.taskType || 'Visit',
    time_label: payload.time_label || payload.timeLabel || 'Today',
    contact_name: payload.contact_name || payload.contactName || '',
    phone: payload.phone || '+971 50 123 4567',
    location: payload.location || 'Dubai, UAE',
    description: payload.description || payload.subtitle || '',
    lead_id: payload.lead_id,
    customer_id: payload.customer_id,
    related_to_title: payload.related_to_title || payload.title || '',
    assigned_user_id: payload.assigned_user_id || 'usr_1001',
    assigned_user_name: payload.assigned_user_name || 'Sarah Connor',
    due_date: payload.due_date || payload.scheduled_at || new Date(Date.now() + 86400000).toISOString(),
    scheduled_at: payload.scheduled_at || new Date().toISOString(),
    priority: payload.priority || 'medium',
    status: payload.status || 'pending',
    is_completed: payload.is_completed || false,
    created_at: payload.created_at || new Date().toISOString()
  };

  if (supabase) {
    try {
      // tasks.assignee_id is NOT NULL and must be a user in profiles.
      const assigneeId = [payload.assignee_id, payload.assigned_user_id].find(isUUID);
      if (!assigneeId) {
        console.warn('[Supabase Task Insert Skipped]: no assignee_id (profiles user UUID) supplied; saved locally only');
      } else {
        const status = String(newTask.status).toLowerCase();
        const sanitized = {
          branch_id: await resolveBranchId(supabase, payload.branch_id || payload.branch || newTask.location),
          title: newTask.title,
          due_at: newTask.due_date,
          status: ['done', 'completed'].includes(status) || newTask.is_completed ? 'done' : status === 'cancelled' ? 'cancelled' : 'open',
          assignee_id: assigneeId,
        };
        if (isUUID(newTask.lead_id)) sanitized.lead_id = newTask.lead_id;
        const { error } = await supabase.from('tasks').insert([sanitized]);
        if (error) console.error('[Supabase Task Insert Error]:', error.code, error.message);
      }
    } catch (e) {
      console.warn('[Supabase Task Insert Notice]:', e.message);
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
    if (payload.status !== undefined && !['open', 'pending', 'done', 'completed', 'cancelled'].includes(st)) {
      return { error: "status must be one of open, pending, done, completed, cancelled" };
    }
    const done = ['done', 'completed'].includes(st) || payload.is_completed === true;
    update.status = done ? 'done' : st === 'cancelled' ? 'cancelled' : 'open';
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

  const index = store.tasks.findIndex(t => t.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Task not found' });
  const { id: _ignore, ...rest } = payload;
  store.tasks[index] = { ...store.tasks[index], ...rest };
  return res.json({ success: true, message: 'Task updated successfully', data: store.tasks[index] });
});

// PATCH /api/tasks/:id/status - Update task status
router.patch('/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status, is_completed } = req.body;

  if (supabase) {
    const result = await updateRow(supabase, 'tasks', id, { status });
    if (result.data) return res.json({ success: true, message: 'Task status updated', data: result.data });
    return sendUpdateFailure(res, 'Task', result);
  }

  const task = store.tasks.find(t => t.id === id);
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

  const index = store.tasks.findIndex(t => t.id === id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Task not found' });
  store.tasks.splice(index, 1);
  return res.json({ success: true, message: 'Task deleted successfully' });
});

module.exports = router;
