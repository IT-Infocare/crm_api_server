const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { randomUUID } = require('crypto');

process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef';
process.env.RESET_SECRET = 'test-secret';
process.env.API_PREFIX = '/api';
process.env.ENABLE_MOCK_FALLBACK = 'false';

const ADMIN_ID = 'a0000000-0000-4000-a000-000000000001';
const SALES_DXB_ID = 'c0000000-0000-4000-a000-000000000003';
const B_DXB = 'd0000000-0000-4000-a000-000000000010';
const B_KER = 'd0000000-0000-4000-a000-000000000011';
const B_IRQ = 'd0000000-0000-4000-a000-000000000012';
const DEAL_DXB = 'e0000000-0000-4000-a000-000000000020';
const DEAL_KER = 'e0000000-0000-4000-a000-000000000021';
const LEAD_DXB = 'f0000000-0000-4000-a000-000000000030';
const LEAD_KER = 'f0000000-0000-4000-a000-000000000031';
const ACT_KER = 'f1000000-0000-4000-a000-000000000041';
const QUOTE_KER = 'f2000000-0000-4000-a000-000000000051';

const removedStoragePaths = [];
let tasksTableQueries = 0;

const tables = {
  users: [
    { id: ADMIN_ID, username: 'admin', name: 'Admin', email: 'admin@x.ae', password: 'pw-admin-123', role: 'admin', branch: 'Dubai' },
    { id: SALES_DXB_ID, username: 'sales_dxb', name: 'Dubai Sales', email: 'dxb@x.ae', password: 'pw-sales-123', role: 'branch_sales', branch: 'Dubai' },
  ],
  branches: [
    { id: B_DXB, code: 'DXB', name: 'Dubai', city: 'Dubai', short_name: 'DXB' },
    { id: B_KER, code: 'KER', name: 'Infocare Back Office — Kerala', city: 'Kochi', short_name: 'Kerala' },
    { id: B_IRQ, code: 'IRQ', name: 'InfoCare System Iraq', city: 'Baghdad', short_name: 'Iraq' },
  ],
  leads: [
    {
      id: LEAD_DXB, branch_id: B_DXB, branch: 'Dubai', contact_name: 'Zara Khan', company_name: 'Gulf Security',
      phone: '+971500000001', email: 'zara@gulf.ae', requirement: '32-cam CCTV', owner_name: 'Anand',
      estimated_value: 25000, status: 'new', stage: 'new', source: 'website', created_by: SALES_DXB_ID,
      created_at: new Date().toISOString(),
    },
    {
      id: LEAD_KER, branch_id: B_KER, branch: 'Kerala', contact_name: 'Arun Nair', company_name: 'Kochi Tech',
      phone: '+919999999999', email: 'arun@kochi.in', requirement: 'Access Control', owner_name: 'Manoj',
      estimated_value: 10000, status: 'new', stage: 'new', source: 'referral', created_by: ADMIN_ID,
      created_at: new Date().toISOString(),
    },
  ],
  customers: [
    { id: 'f3000000-0000-4000-a000-000000000060', name: 'Zara Khan', company_name: 'Gulf Security', phone: '+971500000001', email: 'zara@gulf.ae', branch: 'Dubai' },
    { id: 'f3000000-0000-4000-a000-000000000061', name: 'Arun Nair', company_name: 'Kochi Tech', phone: '+919999999999', email: 'arun@kochi.in', branch: 'Kerala' },
  ],
  deals: [
    { id: DEAL_DXB, branch_id: B_DXB, name: 'Gulf Security CCTV', value_aed: 25000, stage: 'site_survey', created_at: new Date().toISOString() },
    { id: DEAL_KER, branch_id: B_KER, name: 'Kochi Tech Access', value_aed: 10000, stage: 'negotiation', created_at: new Date().toISOString() },
  ],
  quotations: [
    { id: QUOTE_KER, branch_id: B_KER, deal_id: DEAL_KER, number: 'QT-KER-001', status: 'draft', subtotal_aed: 10000, vat_aed: 500, total_aed: 10500, created_at: new Date().toISOString() },
  ],
  quotation_lines: [],
  activities: [
    { id: ACT_KER, lead_id: LEAD_KER, branch_id: B_KER, type: 'note', summary: 'Kerala internal note', occurred_at: new Date().toISOString() },
  ],
  attachments: [
    { id: 'f4000000-0000-4000-a000-000000000070', entity_type: 'lead', entity_id: LEAD_DXB, storage_path: `lead/${LEAD_DXB}/spec.pdf` },
  ],
  tasks: [
    { id: 'f5000000-0000-4000-a000-000000000080', branch_id: B_DXB, lead_id: LEAD_DXB, title: 'Open DXB task', status: 'open', due_at: new Date().toISOString() },
    { id: 'f5000000-0000-4000-a000-000000000081', branch_id: B_DXB, lead_id: LEAD_DXB, title: 'Completed DXB task', status: 'done', due_at: new Date().toISOString() },
    { id: 'f5000000-0000-4000-a000-000000000082', branch_id: B_KER, lead_id: LEAD_KER, title: 'Open KER task', status: 'open', due_at: new Date().toISOString() },
  ],
  profiles: [],
};

function matchesIlike(val, pattern) {
  const s = String(val || '').toLowerCase();
  const p = String(pattern || '').toLowerCase();
  if (p.startsWith('%') && p.endsWith('%')) return s.includes(p.slice(1, -1));
  const unescaped = p.replace(/\\(.)/g, '$1');
  return s === unescaped;
}

function table(name) {
  if (name === 'tasks') tasksTableQueries++;
  const st = { f: [], op: 'select', payload: null, range: null, countMode: false };
  const matchAll = (rows) => rows.filter((r) => st.f.every((f) => f(r)));
  const exec = () => {
    const list = tables[name] || (tables[name] = []);
    if (st.op === 'insert') {
      const inserted = [];
      for (const raw of st.payload) {
        const row = { id: raw.id || randomUUID(), ...raw };
        list.push(row);
        inserted.push({ ...row });
      }
      return { data: inserted, error: null };
    }
    if (st.op === 'update') {
      const matched = matchAll(list);
      for (const r of matched) Object.assign(r, st.payload);
      return { data: matched.map((r) => ({ ...r })), error: null };
    }
    if (st.op === 'delete') {
      const matched = matchAll(list);
      matched.forEach((r) => list.splice(list.indexOf(r), 1));
      return { data: matched.map((r) => ({ ...r })), error: null };
    }
    let rows = matchAll(list).map((r) => ({ ...r }));
    const count = rows.length;
    if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1);
    return { data: rows, count: st.countMode ? count : undefined, error: null };
  };

  const b = {
    select(_cols, opts) { if (opts && opts.count) st.countMode = true; return b; },
    insert(rows) { st.op = 'insert'; st.payload = Array.isArray(rows) ? rows : [rows]; return b; },
    update(patch) { st.op = 'update'; st.payload = patch; return b; },
    delete() { st.op = 'delete'; return b; },
    eq(c, v) { st.f.push((r) => r[c] === v); return b; },
    neq(c, v) { st.f.push((r) => r[c] !== v); return b; },
    in(c, arr) { st.f.push((r) => arr.includes(r[c])); return b; },
    ilike(c, v) { st.f.push((r) => matchesIlike(r[c], v)); return b; },
    or(expr) {
      const clauses = expr.split(',');
      st.f.push((r) => clauses.some((cl) => {
        const m = /^([^.]+)\.ilike\.(.+)$/.exec(cl.trim());
        if (m) return matchesIlike(r[m[1]], m[2]);
        const mEq = /^([^.]+)\.eq\.(.+)$/.exec(cl.trim());
        if (mEq) return String(r[mEq[1]]) === mEq[2];
        return false;
      }));
      return b;
    },
    not(c, op, v) {
      if (op === 'is' && v === null) st.f.push((r) => r[c] != null);
      return b;
    },
    order: () => b,
    limit: () => b,
    range(from, to) { st.range = [from, to]; return b; },
    single() {
      const res = exec();
      if (res.error) return Promise.resolve({ data: null, error: res.error });
      return Promise.resolve({ data: res.data[0] || null, error: res.data[0] ? null : { code: 'PGRST116', message: 'Not found' } });
    },
    maybeSingle() {
      const res = exec();
      if (res.error) return Promise.resolve({ data: null, error: res.error });
      return Promise.resolve({ data: res.data[0] || null, error: null });
    },
    then(resolve) { resolve(exec()); },
  };
  return b;
}

const supabaseStub = {
  from: table,
  storage: {
    from: () => ({
      remove: async (paths) => { removedStoragePaths.push(...paths); return { data: paths, error: null }; },
    }),
  },
};

const dbPath = require.resolve(path.join('..', 'src', 'config', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: supabaseStub, hasSupabase: () => true } };

const app = require('../src/app');
const { isHashed } = require('../src/utils/password');
const { resolveBranchId, sanitizePostgrestValue } = require('../src/utils/normalize');

let server;
let base;
test.before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => server.close());

const call = async (method, p, { token, body } = {}) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => ({})) };
};
const login = async (username, password) => (await call('POST', '/auth/login', { body: { username, password } })).json.data.token;

test('P0: security headers present and legacy password transparently upgraded to scrypt on login', async () => {
  const res = await call('POST', '/auth/login', { body: { username: 'admin', password: 'pw-admin-123' } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(res.headers.get('x-powered-by'), null);
  assert.ok(isHashed(tables.users[0].password), 'Admin password should be upgraded to scrypt hash after login');
  // Second login succeeds against the newly hashed password
  const res2 = await call('POST', '/auth/login', { body: { username: 'admin', password: 'pw-admin-123' } });
  assert.strictEqual(res2.status, 200);
});

test('P0: user creation requires valid password, hashes it, and never leaks password', async () => {
  const admin = await login('admin', 'pw-admin-123');
  const bad = await call('POST', '/users', { token: admin, body: { username: 'nopass' } });
  assert.strictEqual(bad.status, 400);

  const ok = await call('POST', '/users', {
    token: admin,
    body: { username: 'newrep', name: 'New Rep', email: 'rep@x.ae', password: 'StrongPassword99', role: 'branch_sales', branch: 'Dubai' },
  });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.data.password, undefined);
  const stored = tables.users.find((u) => u.username === 'newrep');
  assert.ok(isHashed(stored.password));
});

test('P0/P1: branch normalization resolves Kerala & Iraq and sanitizes PostgREST input', async () => {
  assert.strictEqual(await resolveBranchId(supabaseStub, 'Kerala'), B_KER);
  assert.strictEqual(await resolveBranchId(supabaseStub, 'Iraq'), B_IRQ);
  assert.strictEqual(sanitizePostgrestValue('foo,id.eq.1()%*'), 'foo id.eq.1');
});

test('P1: leads search, owner update, convert, customer dedup, and activity IDOR protection', async () => {
  const admin = await login('admin', 'pw-admin-123');
  const sales = await login('sales_dxb', 'pw-sales-123');

  // Search works on Supabase
  const searched = await call('GET', '/leads?search=Zara&page=abc&limit=9999', { token: admin });
  assert.strictEqual(searched.status, 200);
  assert.strictEqual(searched.json.data.length, 1);
  assert.strictEqual(searched.json.data[0].id, LEAD_DXB);
  assert.strictEqual(searched.json.pagination.page, 1);
  assert.strictEqual(searched.json.pagination.limit, 200);

  // PATCH /leads/:id/owner persists to Supabase
  const owned = await call('PATCH', `/leads/${LEAD_DXB}/owner`, { token: admin, body: { owner_name: 'Dileep' } });
  assert.strictEqual(owned.status, 200);
  assert.strictEqual(tables.leads.find((l) => l.id === LEAD_DXB).owner_name, 'Dileep');

  // Cross-lead activity IDOR blocked (sales_dxb tries modifying Kerala activity via Dubai lead URL)
  const idorPut = await call('PUT', `/leads/${LEAD_DXB}/activities/${ACT_KER}`, { token: sales, body: { description: 'hacked' } });
  assert.strictEqual(idorPut.status, 404);
  const idorDel = await call('DELETE', `/leads/${LEAD_DXB}/activities/${ACT_KER}`, { token: sales });
  assert.strictEqual(idorDel.status, 404);

  // Customer deduplication on POST /leads when same phone exists
  const custCountBefore = tables.customers.length;
  const dupLead = await call('POST', '/leads', {
    token: sales,
    body: { contact_name: 'Zara Khan', company_name: 'Gulf Security', phone: '+971500000001', branch: 'Dubai' },
  });
  assert.strictEqual(dupLead.status, 201);
  assert.strictEqual(tables.customers.length, custCountBefore);

  // POST /leads/:id/convert persists to Supabase
  const conv = await call('POST', `/leads/${LEAD_DXB}/convert`, { token: sales });
  assert.strictEqual(conv.status, 200);
  assert.strictEqual(conv.json.data.lead.status, 'converted');
});

test('P1: quotations create (with lines), update mapping, branch_sales scoping, and delete returns 200', async () => {
  const sales = await login('sales_dxb', 'pw-sales-123');
  const admin = await login('admin', 'pw-admin-123');

  // branch_sales cannot view/delete Kerala quotation
  assert.strictEqual((await call('GET', `/quotations/${QUOTE_KER}`, { token: sales })).status, 404);
  assert.strictEqual((await call('DELETE', `/quotations/${QUOTE_KER}`, { token: sales })).status, 404);

  // Create quotation with line items
  const created = await call('POST', '/quotations', {
    token: sales,
    body: {
      deal_id: DEAL_DXB,
      quotation_number: 'QT-DXB-100',
      subtotal: 1000,
      vat_amount: 50,
      total_amount: 1050,
      items: [{ description: '4MP IP Camera', quantity: 2, unit_price: 500 }],
    },
  });
  assert.strictEqual(created.status, 201);
  const qId = created.json.data.id;
  assert.ok(!qId.startsWith('qt_'), 'Should return real DB UUID');
  assert.strictEqual(created.json.data.items.length, 1);
  assert.strictEqual(tables.quotation_lines.length, 1);

  // PUT maps client fields properly
  const updated = await call('PUT', `/quotations/${qId}`, {
    token: sales,
    body: { quotation_number: 'QT-DXB-101', total_amount: 2100 },
  });
  assert.strictEqual(updated.status, 200);
  assert.strictEqual(updated.json.data.quotation_number, 'QT-DXB-101');
  assert.strictEqual(updated.json.data.total_amount, 2100);

  // DELETE returns 200 (not 404!) and deletes child lines
  const del = await call('DELETE', `/quotations/${qId}`, { token: admin });
  assert.strictEqual(del.status, 200);
  assert.strictEqual(tables.quotation_lines.filter((l) => l.quotation_id === qId).length, 0);
});

test('P1/P2: tasks branch scoping, status normalization, dashboard excludes done tasks, pipeline skips tasks scan', async () => {
  const sales = await login('sales_dxb', 'pw-sales-123');

  // Tasks list scopes branch_sales to Dubai only
  const tasksRes = await call('GET', '/tasks?branch=All', { token: sales });
  assert.strictEqual(tasksRes.status, 200);
  assert.ok(tasksRes.json.data.every((t) => t.branch_id === B_DXB));

  // PATCH /tasks/:id/status normalizes 'completed' -> 'done'
  const taskId = tables.tasks[0].id;
  const patchRes = await call('PATCH', `/tasks/${taskId}/status`, { token: sales, body: { status: 'completed' } });
  assert.strictEqual(patchRes.status, 200);
  assert.strictEqual(patchRes.json.data.status, 'done');
  assert.ok(patchRes.json.data.completed_at);

  // Dashboard counts only open/pending tasks (both DXB tasks are now 'done' -> 0 follow-ups)
  const dash = await call('GET', '/dashboard/summary', { token: sales });
  assert.strictEqual(dash.status, 200);
  assert.strictEqual(dash.json.data.follow_ups_due, 0);

  // Pipeline does not scan tasks table at all
  const beforeTaskQueries = tasksTableQueries;
  const pipe = await call('GET', '/pipeline', { token: sales });
  assert.strictEqual(pipe.status, 200);
  assert.strictEqual(tasksTableQueries, beforeTaskQueries);

  // Lead delete cleans up attachments & storage paths
  const delLead = await call('DELETE', `/leads/${LEAD_DXB}`, { token: sales });
  assert.strictEqual(delLead.status, 200);
  assert.ok(removedStoragePaths.includes(`lead/${LEAD_DXB}/spec.pdf`));
});

test('dashboard follow-ups: mine=true scopes per user and sorts today/upcoming/overdue ascending with full details', async () => {
  const admin = await login('admin', 'pw-admin-123');
  const sales = await login('sales_dxb', 'pw-sales-123');

  const now = new Date();
  const tzOffsetMin = 240; // UTC+4
  const localNow = new Date(now.getTime() + tzOffsetMin * 60000);
  const startOfLocalDay = new Date(
    Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - tzOffsetMin * 60000
  );
  const todayEarly = new Date(startOfLocalDay.getTime() + 9 * 3600000).toISOString();
  const todayLate = new Date(startOfLocalDay.getTime() + 16 * 3600000).toISOString();
  const tomorrow = new Date(startOfLocalDay.getTime() + 34 * 3600000).toISOString();
  const yesterday = new Date(startOfLocalDay.getTime() - 12 * 3600000).toISOString();

  tables.leads.push(
    {
      id: 'f9000000-0000-4000-a000-000000000001',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Late Today Co', contact_name: 'Mr Late', phone: '+971501111111',
      requirement: 'CCTV upgrade', owner_id: SALES_DXB_ID, owner_name: 'Dubai Sales',
      status: null, stage: 'new',
      next_follow_up_at: todayLate, next_follow_up_type: 'call',
    },
    {
      id: 'f9000000-0000-4000-a000-000000000002',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Early Today Co', contact_name: 'Ms Early', phone: '+971502222222',
      requirement: 'Access control', owner_id: null, owner_name: 'Dubai Sales',
      status: 'new', stage: 'qualified',
      next_follow_up_at: todayEarly, next_follow_up_type: 'visit',
    },
    {
      id: 'f9000000-0000-4000-a000-000000000003',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Tomorrow Co', contact_name: 'Mr Next', phone: '+971503333333',
      requirement: 'SIRA renewal', owner_id: SALES_DXB_ID, owner_name: 'Dubai Sales',
      status: 'new', stage: 'proposal',
      next_follow_up_at: tomorrow, next_follow_up_type: 'call',
    },
    {
      id: 'f9000000-0000-4000-a000-000000000004',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Admin Only Co', contact_name: 'Boss Client', phone: '+971504444444',
      requirement: 'Enterprise BMS', owner_id: ADMIN_ID, owner_name: 'Admin',
      status: 'new', stage: 'new',
      next_follow_up_at: todayEarly, next_follow_up_type: 'visit',
    },
    {
      id: 'f9000000-0000-4000-a000-000000000005',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Overdue Co', contact_name: 'Mr Past', phone: '+971505555555',
      requirement: 'Follow up quote', owner_id: SALES_DXB_ID, owner_name: 'Dubai Sales',
      status: 'new', stage: 'new',
      next_follow_up_at: yesterday, next_follow_up_type: 'call',
    },
    {
      id: 'f9000000-0000-4000-a000-000000000006',
      branch_id: B_DXB, branch: 'Dubai',
      company_name: 'Converted Co', contact_name: 'Done Client',
      owner_id: SALES_DXB_ID, status: 'converted', stage: 'won',
      next_follow_up_at: todayEarly, next_follow_up_type: 'call',
    }
  );

  // Sales user with mine=true gets only their own active leads (not Admin's, not Converted)
  const salesRes = await call('GET', `/dashboard/follow-ups?mine=true&tz_offset_minutes=${tzOffsetMin}`, { token: sales });
  assert.strictEqual(salesRes.status, 200);
  const sData = salesRes.json.data;
  assert.strictEqual(sData.today.length, 2);
  // Ascending order: Early Today Co before Late Today Co
  assert.strictEqual(sData.today[0].company_name, 'Early Today Co');
  assert.strictEqual(sData.today[0].phone, '+971502222222');
  assert.strictEqual(sData.today[0].requirement, 'Access control');
  assert.strictEqual(sData.today[1].company_name, 'Late Today Co');
  assert.strictEqual(sData.upcoming.length, 1);
  assert.strictEqual(sData.upcoming[0].company_name, 'Tomorrow Co');
  assert.strictEqual(sData.overdue.length, 1);
  assert.strictEqual(sData.overdue[0].company_name, 'Overdue Co');

  // Admin with mine=true gets only Admin's own follow-up
  const adminRes = await call('GET', `/dashboard/follow-ups?mine=true&tz_offset_minutes=${tzOffsetMin}`, { token: admin });
  assert.strictEqual(adminRes.status, 200);
  assert.strictEqual(adminRes.json.data.today.length, 1);
  assert.strictEqual(adminRes.json.data.today[0].company_name, 'Admin Only Co');
});

test('lead activities completion: supports POST/PUT is_completed and materializing synthetic intake activity', async () => {
  const admin = await login('admin', 'pw-admin-123');
  const leadId = LEAD_KER;

  // Materialize synthetic act_intake_<leadId> as completed
  const synthRes = await call('PUT', `/leads/${leadId}/activities/act_intake_${leadId}`, {
    token: admin,
    body: { type: 'lead_created', description: 'Lead captured', is_completed: true },
  });
  assert.strictEqual(synthRes.status, 200);
  assert.strictEqual(synthRes.json.data.is_completed, true);
  assert.ok(synthRes.json.data.completed_at);

  // Toggle completed -> pending -> completed on real activity UUID
  const actId = synthRes.json.data.id;
  const undoRes = await call('PUT', `/leads/${leadId}/activities/${actId}`, {
    token: admin,
    body: { type: 'note', description: 'Lead captured', is_completed: false },
  });
  assert.strictEqual(undoRes.status, 200);
  assert.strictEqual(undoRes.json.data.is_completed, false);
  assert.strictEqual(undoRes.json.data.completed_at, null);

  // POST new completed activity directly (e.g. completing a follow-up)
  const postRes = await call('POST', `/leads/${leadId}/activities`, {
    token: admin,
    body: { type: 'call', description: 'Completed Call follow-up', is_completed: true },
  });
  assert.strictEqual(postRes.status, 201);
  assert.strictEqual(postRes.json.data.is_completed, true);
});

test('multi-branch branch_sales: preserves single selected branch on write and cleans legacy comma-separated branch in pipeline', async () => {
  const MULTI_USER_ID = 'c1000000-0000-4000-a000-000000000099';
  tables.users.push({
    id: MULTI_USER_ID,
    username: 'multi_sales',
    name: 'Soniya Multi',
    email: 'soniya@x.ae',
    password: 'pw-multi-123',
    role: 'branch_sales',
    branch: 'Dubai, INFOCARE FZC, INFOCARE DXB, INFOCARE RAK',
  });
  const token = await login('multi_sales', 'pw-multi-123');

  // Creating a lead under one of her assigned branches keeps ONLY that single branch
  const rakLead = await call('POST', '/leads', {
    token,
    body: {
      company_name: 'RAK Packaging LLC',
      contact_name: 'Haroon',
      phone: '+971501234567',
      requirement: 'CCTV',
      branch: 'INFOCARE RAK',
    },
  });
  assert.strictEqual(rakLead.status, 201);
  assert.strictEqual(rakLead.json.data.branch, 'INFOCARE RAK');
  assert.ok(!rakLead.json.data.branch.includes(','));

  // Creating a lead with an unassigned branch falls back to first single branch (never comma list)
  const fallbackLead = await call('POST', '/leads', {
    token,
    body: {
      company_name: 'Unassigned Test Co',
      contact_name: 'Test',
      phone: '+971507654321',
      requirement: 'Access Control',
      branch: 'Iraq',
    },
  });
  assert.strictEqual(fallbackLead.status, 201);
  assert.strictEqual(fallbackLead.json.data.branch, 'Dubai');
  assert.ok(!fallbackLead.json.data.branch.includes(','));

  // Legacy polluted row in DB returns clean single branch in /api/pipeline
  tables.leads.push({
    id: 'f9900000-0000-4000-a000-000000000099',
    branch_id: B_DXB,
    branch: 'Dubai, INFOCARE FZC, INFOCARE DXB, INFOCARE RAK',
    company_name: 'Legacy Polluted Co',
    contact_name: 'Old Contact',
    requirement: 'Cameras',
    owner_name: 'Soniya',
    status: 'new',
    stage: 'new',
    created_at: new Date().toISOString(),
  });
  const pipe = await call('GET', '/pipeline', { token });
  assert.strictEqual(pipe.status, 200);
  const legacyCard = pipe.json.data.find((d) => d.company_name === 'Legacy Polluted Co');
  assert.ok(legacyCard);
  assert.ok(!legacyCard.branch.includes(','), `Expected single branch, got: ${legacyCard.branch}`);
});

test('POST /api/leads blocks duplicate submissions with 409 Conflict', async () => {
  const admin = await login('admin', 'pw-admin-123');
  const body = {
    company_name: 'Unique Dup Check LLC',
    contact_name: 'Mr Unique',
    requirement: '50 CCTV cameras',
    phone: '+971509998888',
    branch: 'Dubai',
  };
  const first = await call('POST', '/leads', { token: admin, body });
  assert.strictEqual(first.status, 201);

  const second = await call('POST', '/leads', { token: admin, body });
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.json.success, false);
});
