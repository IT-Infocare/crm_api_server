// Attachments for leads and quotations. Mounted by leads.js / quotations.js:
//   router.use('/:id/attachments', require('./attachments')('lead' | 'quotation'))
//
// Upload flow (private bucket, files never pass through this server):
//   1. POST   /:id/attachments/presign  -> signed upload URL + storage_path
//   2. client PUTs the file bytes to upload_url
//   3. POST   /:id/attachments          -> verifies the object, saves metadata row
//   GET    /:id/attachments             -> list, each with a short-lived signed download_url
//   DELETE /:id/attachments/:attachmentId
const express = require('express');
const { randomUUID } = require('crypto');
const { supabase } = require('../config/db');
const { isUUID } = require('../utils/normalize');
const { requireRole } = require('../middleware/auth');

const BUCKET = process.env.ATTACHMENTS_BUCKET || 'attachments';
const MAX_SIZE = 10 * 1024 * 1024; // 10 MB
const DOWNLOAD_TTL = 3600; // seconds (1 hour)

const ALLOWED = {
  pdf: ['application/pdf'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ppt: ['application/vnd.ms-powerpoint'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  csv: ['text/csv'],
  txt: ['text/plain'],
  jpg: ['image/jpeg'], jpeg: ['image/jpeg'],
  png: ['image/png'], webp: ['image/webp'], heic: ['image/heic'],
};

function sanitizeFileName(name) {
  let n = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '');
  n = n.split(/[\\/]/).pop(); // strip any path
  n = n.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').replace(/_{2,}/g, '_');
  if (n.length > 100) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 ? n.slice(dot) : '';
    n = n.slice(0, 100 - ext.length) + ext;
  }
  return n;
}

/** Returns { error } or { fileName, fileType, fileSize }. */
function validateFileMeta(body) {
  const fileName = sanitizeFileName(body.file_name);
  if (!fileName || !fileName.includes('.')) return { error: 'file_name with an extension is required' };
  const ext = fileName.split('.').pop().toLowerCase();
  if (!ALLOWED[ext]) return { error: `File type .${ext} is not allowed. Allowed: ${Object.keys(ALLOWED).join(', ')}` };
  const fileType = String(body.file_type || '').toLowerCase().trim();
  if (!ALLOWED[ext].includes(fileType)) return { error: `file_type must be ${ALLOWED[ext].join(' or ')} for .${ext} files` };
  const fileSize = Number(body.file_size);
  if (!Number.isInteger(fileSize) || fileSize <= 0) return { error: 'file_size must be a positive integer (bytes)' };
  if (fileSize > MAX_SIZE) return { error: `File exceeds the ${MAX_SIZE / 1024 / 1024} MB limit` };
  return { fileName, fileType, fileSize };
}

const memory = []; // used only when Supabase is not configured

module.exports = function attachmentRoutes(entityType) {
  const router = express.Router({ mergeParams: true });
  const table = entityType === 'lead' ? 'leads' : 'quotations';
  const label = entityType === 'lead' ? 'Lead' : 'Quotation';

  // Validates :id and that the parent exists. Sends the response on failure.
  async function loadParent(req, res, next) {
    const { id } = req.params;
    if (!isUUID(id)) return res.status(404).json({ success: false, message: `${label} not found` });
    if (!supabase) return next();
    const { data, error } = await supabase.from(table).select('id').eq('id', id).maybeSingle();
    if (error) return res.status(500).json({ success: false, message: 'Failed to look up ' + label.toLowerCase() });
    if (!data) return res.status(404).json({ success: false, message: `${label} not found` });
    next();
  }
  router.use(loadParent);

  const withUrl = async (row) => {
    let view_url = null;
    let download_url = null;
    if (supabase) {
      const [viewRes, dlRes] = await Promise.all([
        supabase.storage.from(BUCKET).createSignedUrl(row.storage_path, DOWNLOAD_TTL),
        supabase.storage.from(BUCKET).createSignedUrl(row.storage_path, DOWNLOAD_TTL, { download: row.file_name }),
      ]);
      view_url = viewRes.data ? viewRes.data.signedUrl : null;
      download_url = dlRes.data ? dlRes.data.signedUrl : null;
    }
    return {
      ...row,
      view_url,
      download_url,
      download_url_expires_in: DOWNLOAD_TTL,
    };
  };

  // GET /:id/attachments/:attachmentId/url -> fresh signed view_url & download_url
  router.get('/:attachmentId/url', async (req, res) => {
    const { id, attachmentId } = req.params;
    if (!isUUID(attachmentId)) return res.status(404).json({ success: false, message: 'Attachment not found' });
    if (!supabase) return res.status(404).json({ success: false, message: 'Attachment not found' });
    const { data: row, error } = await supabase.from('attachments').select('*')
      .eq('id', attachmentId).eq('entity_type', entityType).eq('entity_id', id).maybeSingle();
    if (error) return res.status(500).json({ success: false, message: 'Failed to look up attachment' });
    if (!row) return res.status(404).json({ success: false, message: 'Attachment not found' });
    return res.json({ success: true, data: await withUrl(row) });
  });

  // GET /:id/attachments
  router.get('/', async (req, res) => {
    const { id } = req.params;
    let rows;
    if (supabase) {
      const { data, error } = await supabase.from('attachments').select('*')
        .eq('entity_type', entityType).eq('entity_id', id).order('created_at', { ascending: false });
      if (error) {
        console.error('[Attachments List Error]:', error.code, error.message);
        return res.status(500).json({ success: false, message: 'Failed to load attachments' });
      }
      rows = data || [];
    } else {
      rows = memory.filter((a) => a.entity_type === entityType && a.entity_id === id);
    }
    return res.json({ success: true, data: await Promise.all(rows.map(withUrl)) });
  });

  // POST /:id/attachments/presign  { file_name, file_type, file_size }
  router.post('/presign', async (req, res) => {
    const v = validateFileMeta(req.body || {});
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    if (!supabase) return res.status(503).json({ success: false, message: 'File storage is not configured' });
    const storagePath = `${entityType}/${req.params.id}/${randomUUID()}_${v.fileName}`;
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(storagePath);
    if (error || !data) {
      console.error('[Attachments Presign Error]:', error && error.message);
      return res.status(502).json({ success: false, message: 'Could not create upload URL' });
    }
    return res.json({
      success: true,
      data: {
        upload_url: data.signedUrl, // PUT the raw file bytes here with Content-Type = file_type
        token: data.token,
        storage_path: storagePath,
        file_name: v.fileName,
        max_size: MAX_SIZE,
      },
    });
  });

  // POST /:id/attachments  { file_name, file_type, file_size, storage_path }
  router.post('/', async (req, res) => {
    const body = req.body || {};
    const v = validateFileMeta(body);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const prefix = `${entityType}/${req.params.id}/`;
    const sp = String(body.storage_path || '');
    if (!sp.startsWith(prefix) || sp.includes('..') || sp.slice(prefix.length).includes('/')) {
      return res.status(400).json({ success: false, message: 'storage_path is invalid for this record' });
    }
    if (!supabase) return res.status(503).json({ success: false, message: 'File storage is not configured' });

    // Verify the upload actually happened and the real size is within limits.
    const objName = sp.slice(prefix.length);
    const { data: found, error: listErr } = await supabase.storage.from(BUCKET).list(prefix.slice(0, -1), { search: objName, limit: 5 });
    const obj = (found || []).find((o) => o.name === objName);
    if (listErr || !obj) return res.status(400).json({ success: false, message: 'Uploaded file not found in storage' });
    const realSize = obj.metadata && Number(obj.metadata.size);
    if (realSize && realSize > MAX_SIZE) {
      await supabase.storage.from(BUCKET).remove([sp]);
      return res.status(400).json({ success: false, message: 'File exceeds the size limit' });
    }

    const row = {
      entity_type: entityType,
      entity_id: req.params.id,
      file_name: v.fileName,
      file_type: v.fileType,
      file_size: realSize || v.fileSize,
      storage_path: sp,
    };
    // Identity comes from the verified token only, never from the request body.
    if (isUUID(req.user.id)) row.uploaded_by = req.user.id;
    let { data, error } = await supabase.from('attachments').insert([row]).select().single();
    if (error && row.uploaded_by && ['23503', '22P02'].includes(error.code)) {
      // uploaded_by FK targets a different table than users; keep the upload, drop the link.
      delete row.uploaded_by;
      ({ data, error } = await supabase.from('attachments').insert([row]).select().single());
    }
    if (error) {
      console.error('[Attachments Insert Error]:', error.code, error.message);
      return res.status(500).json({ success: false, message: 'Failed to save attachment' });
    }
    return res.status(201).json({ success: true, message: 'Attachment saved', data: await withUrl(data) });
  });

  // DELETE /:id/attachments/:attachmentId
  router.delete('/:attachmentId', requireRole('admin', 'management'), async (req, res) => {
    const { id, attachmentId } = req.params;
    if (!isUUID(attachmentId)) return res.status(404).json({ success: false, message: 'Attachment not found' });
    if (!supabase) return res.status(404).json({ success: false, message: 'Attachment not found' });
    const { data: row, error } = await supabase.from('attachments').select('*')
      .eq('id', attachmentId).eq('entity_type', entityType).eq('entity_id', id).maybeSingle();
    if (error) return res.status(500).json({ success: false, message: 'Failed to look up attachment' });
    if (!row) return res.status(404).json({ success: false, message: 'Attachment not found' });
    const { error: delErr } = await supabase.from('attachments').delete().eq('id', attachmentId);
    if (delErr) return res.status(500).json({ success: false, message: 'Failed to delete attachment' });
    const { error: rmErr } = await supabase.storage.from(BUCKET).remove([row.storage_path]);
    if (rmErr) console.warn('[Attachments Storage Remove Warning]:', rmErr.message);
    return res.json({ success: true, message: 'Attachment deleted' });
  });

  return router;
};
module.exports.sanitizeFileName = sanitizeFileName;
module.exports.validateFileMeta = validateFileMeta;
