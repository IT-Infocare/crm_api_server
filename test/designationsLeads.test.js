const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { randomUUID } = require('crypto');

process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef';
process.env.RESET_SECRET = 'test-secret';
process.env.API_PREFIX = '/api';
process.env.ENABLE_MOCK_FALLBACK = 'false';

const A = 'a0000000-0000-4000-a000-000000000001';
const V = 'b0000000-0000-4000-a000-000000000002';
const S = 'c0000000-0000-4000-a000-000000000003';
const B_DXB = 'd0000000-0000-4000-a000-000000000010';

const tables = {
  users: [
    { id: A, username: 'admin', name: 'Admin', email: 'admin@x.ae', password: 'pw-admin', role: 'admin', branch: 'Dubai' },
    { id: V, username: 'view', name: 'View', email: 'v@x.ae', password: 'pw-view', role: 'viewer', branch: 'Dubai' },
    { id: S, username: 'sales', name: 'Sales', email: 's@x.ae', password: 'pw-sales', role: 'branch_sales', branch: 'Dubai' },
  ],
  branches: [
    { id: B_DXB, code: 'DXB', name: 'Dubai', city: 'Dubai', short_name: 'DXB' },
  ],
  designations: [
    { id: '10000000-0000-4000-a000-000000000001', name: 'Manager', is_active: true },
    { id: '10000000-0000-4000-a000-000000000002', name: 'CEO', is_active: true },
  ],
  customers: [],
  leads: [],
  profiles: [],
};

function table(name) {
  const st = { f: [], op: 'select', payload: null, orderBy: null };
  const matchAll = (rows) => rows.filter((r) => st.f.every((f) => f(r)));
  const exec = () => {
    const list = tables[name] || (tables[name] = []);
    if (st.op === 'insert') {
      const inserted = [];
      for (const raw of st.payload) {
        if (name === 'designations' && list.some((d) => d.name.toLowerCase() === String(raw.name).toLowerCase())) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        const row = { id: raw.id || randomUUID(), ...raw };
        list.push(row);
        inserted.push({ ...row });
      }
      return { data: inserted, error: null };
    }
    if (st.op === 'update') {
      const matched = matchAll(list);
      for (const r of matched) {
        if (name === 'designations' && st.payload.name && list.some((d) => d.id !== r.id && d.name.toLowerCase() === st.payload.name.toLowerCase())) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        Object.assign(r, st.payload);
      }
      return { data: matched.map((r) => ({ ...r })), error: null };
    }
    if (st.op === 'delete') {
      const matched = matchAll(list);
      matched.forEach((r) => list.splice(list.indexOf(r), 1));
      return { data: matched, error: null };
    }
    let rows = matchAll(list).map((r) => ({ ...r }));
    if (st.orderBy) {
      const { col, ascending } = st.orderBy;
      rows.sort((a, b) => String(a[col] || '').localeCompare(String(b[col] || '')) * (ascending ? 1 : -1));
    }
    return { data: rows, error: null };
  };

  const b = {
    select: () => b,
    insert(rows) { st.op = 'insert'; st.payload = Array.isArray(rows) ? rows : [rows]; return b; },
    update(patch) { st.op = 'update'; st.payload = patch; return b; },
    delete() { st.op = 'delete'; return b; },
    ilike(c, v) { const n = v.replace(/\\(.)/g, '$1').toLowerCase(); st.f.push((r) => String(r[c]).toLowerCase() === n); return b; },
    eq(c, v) { st.f.push((r) => r[c] === v); return b; },
    order(col, opts = {}) { st.orderBy = { col, ascending: opts.ascending !== false }; return b; },
    limit: () => b,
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

const dbPath = require.resolve(path.join('..', 'src', 'config', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: { from: table }, hasSupabase: () => true } };

const app = require('../src/app');
const { normalizeLeadSource } = require('../src/utils/normalize');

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
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const login = async (username, password) => (await call('POST', '/auth/login', { body: { username, password } })).json.data.token;

test('designations: unauthenticated blocked; viewer can list but not write', async () => {
  assert.strictEqual((await call('GET', '/designations')).status, 401);
  const viewer = await login('view', 'pw-view');
  const list = await call('GET', '/designations', { token: viewer });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.json.data.map((d) => d.name), ['CEO', 'Manager']);
  assert.strictEqual((await call('POST', '/designations', { token: viewer, body: { name: 'CTO' } })).status, 403);
});

test('designations: branch_sales can create (with validation & dedup) but cannot update/delete', async () => {
  const sales = await login('sales', 'pw-sales');
  assert.strictEqual((await call('POST', '/designations', { token: sales, body: { name: '   ' } })).status, 400);
  const dup = await call('POST', '/designations', { token: sales, body: { name: 'manager' } });
  assert.strictEqual(dup.status, 409);

  const created = await call('POST', '/designations', { token: sales, body: { name: '  Procurement Lead  ' } });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.json.data.name, 'Procurement Lead');

  const id = created.json.data.id;
  assert.strictEqual((await call('PUT', `/designations/${id}`, { token: sales, body: { name: 'X' } })).status, 403);
  assert.strictEqual((await call('DELETE', `/designations/${id}`, { token: sales })).status, 403);

  const admin = await login('admin', 'pw-admin');
  const updated = await call('PUT', `/designations/${id}`, { token: admin, body: { name: 'Procurement Head', is_active: true } });
  assert.strictEqual(updated.status, 200);
  assert.strictEqual(updated.json.data.name, 'Procurement Head');

  const deleted = await call('DELETE', `/designations/${id}`, { token: admin });
  assert.strictEqual(deleted.status, 200);
});

test('industries: branch_sales can create, viewer blocked, only admin/management can update/delete', async () => {
  const viewer = await login('view', 'pw-view');
  assert.strictEqual((await call('POST', '/industries', { token: viewer, body: { code: 'MED', name: 'Medical' } })).status, 403);

  const sales = await login('sales', 'pw-sales');
  const created = await call('POST', '/industries', {
    token: sales,
    body: { code: 'hosp', name: 'Hospitality', is_active: true },
  });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.json.data.code, 'HOSP');
  assert.strictEqual(created.json.data.name, 'Hospitality');

  const id = created.json.data.id;
  assert.strictEqual((await call('PUT', `/industries/${id}`, { token: sales, body: { name: 'Hotels' } })).status, 403);
  assert.strictEqual((await call('DELETE', `/industries/${id}`, { token: sales })).status, 403);

  const admin = await login('admin', 'pw-admin');
  assert.strictEqual((await call('PUT', `/industries/${id}`, { token: admin, body: { name: 'Hotels & Resorts' } })).status, 200);
  assert.strictEqual((await call('DELETE', `/industries/${id}`, { token: admin })).status, 200);
});

test('leads: persists and updates designation, secondary contact fields, and BNI Reference source', async () => {
  assert.strictEqual(normalizeLeadSource('BNI Reference'), 'bni_reference');
  assert.strictEqual(normalizeLeadSource('bni_reference'), 'bni_reference');

  const sales = await login('sales', 'pw-sales');
  const created = await call('POST', '/leads', {
    token: sales,
    body: {
      contact_name: 'Alice',
      company_name: 'Acme LLC',
      phone: '+971501111111',
      branch: 'Dubai',
      source: 'BNI Reference',
      designation: '  Purchase Manager ',
      contact_name_2: 'Bob',
      contact_number_2: '+971502222222',
      designation_2: 'Engineer',
    },
  });
  assert.strictEqual(created.status, 201);
  const lead = created.json.data;
  assert.strictEqual(lead.source, 'bni_reference');
  assert.strictEqual(lead.designation, 'Purchase Manager');
  assert.strictEqual(lead.contact_name_2, 'Bob');
  assert.strictEqual(lead.contact_number_2, '+971502222222');
  assert.strictEqual(lead.designation_2, 'Engineer');
  assert.strictEqual(lead.captured_by_user_id, S);
  assert.strictEqual(lead.created_by, S);
  assert.strictEqual(lead.owner_id, S);

  // Customer is saved FIRST, and its ID is stored in both customer_id and company_id
  assert.strictEqual(tables.customers.length, 1);
  assert.strictEqual(lead.customer_id, tables.customers[0].id);
  assert.strictEqual(lead.company_id, tables.customers[0].id);
  assert.strictEqual(tables.customers[0].designation, 'Purchase Manager');
  assert.strictEqual(tables.customers[0].contact_name_2, 'Bob');

  // Legacy lead missing customer_id/company_id/created_by/captured_by_user_id/owner_id gets populated on PUT
  const legacyId = 'e0000000-0000-4000-a000-000000000099';
  tables.leads.push({
    id: legacyId,
    contact_name: 'Legacy Contact',
    company_name: 'Legacy Co',
    phone: '+971509999999',
    branch: 'Dubai',
    customer_id: null,
    company_id: null,
    captured_by_user_id: null,
    created_by: null,
    owner_id: null,
  });
  const legacyUpdated = await call('PUT', `/leads/${legacyId}`, {
    token: sales,
    body: { requirement: 'Updated CCTV scope' },
  });
  assert.strictEqual(legacyUpdated.status, 200);
  assert.ok(legacyUpdated.json.data.customer_id);
  assert.strictEqual(legacyUpdated.json.data.company_id, legacyUpdated.json.data.customer_id);
  assert.strictEqual(legacyUpdated.json.data.captured_by_user_id, S);
  assert.strictEqual(legacyUpdated.json.data.created_by, S);
  assert.strictEqual(legacyUpdated.json.data.owner_id, S);

  const updated = await call('PUT', `/leads/${lead.id}`, {
    token: sales,
    body: {
      designation: 'Director',
      contact_name_2: 'Carol',
      contact_number_2: '+971503333333',
      designation_2: '   ',
    },
  });
  assert.strictEqual(updated.status, 200);
  assert.strictEqual(updated.json.data.designation, 'Director');
  assert.strictEqual(updated.json.data.contact_name_2, 'Carol');
  assert.strictEqual(updated.json.data.contact_number_2, '+971503333333');
  assert.strictEqual(updated.json.data.designation_2, null);
});
