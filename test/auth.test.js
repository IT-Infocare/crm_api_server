const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef';
process.env.RESET_SECRET = 'test-secret';
process.env.API_PREFIX = '/api';

const A = 'a0000000-0000-4000-a000-000000000001';
const V = 'b0000000-0000-4000-a000-000000000002';
const S = 'c0000000-0000-4000-a000-000000000003';
const users = [
  { id: A, username: 'admin', name: 'Admin', email: 'admin@x.ae', password: 'pw-admin', role: 'admin', branch: 'Dubai' },
  { id: V, username: 'view', name: 'View', email: 'v@x.ae', password: 'pw-view', role: 'viewer', branch: 'Dubai' },
  { id: S, username: 'sales', name: 'Sales', email: 's@x.ae', password: 'pw-sales', role: 'branch_sales', branch: 'Dubai' },
];
const leads = [
  { id: 'd0000000-0000-4000-a000-000000000001', branch: 'Dubai', created_by: S },
  { id: 'd0000000-0000-4000-a000-000000000002', branch: 'Kerala', created_by: A },
  { id: 'd0000000-0000-4000-a000-000000000003', branch: 'Dubai', created_by: A },
];
const tables = { users, leads };

function table(name) {
  const st = { f: [], del: false };
  const b = {
    select: () => b,
    ilike(c, v) { const n = v.replace(/\\(.)/g, '$1').toLowerCase(); st.f.push((r) => String(r[c]).toLowerCase() === n); return b; },
    eq(c, v) { st.f.push((r) => r[c] === v); return b; },
    limit: () => b,
    delete() { st.del = true; return b; },
    maybeSingle() { return Promise.resolve({ data: (tables[name] || []).find((r) => st.f.every((f) => f(r))) || null, error: null }); },
    then(res) {
      const rows = (tables[name] || []).filter((r) => st.f.every((f) => f(r)));
      if (st.del) rows.forEach((r) => tables[name].splice(tables[name].indexOf(r), 1));
      res({ data: rows.map((r) => ({ ...r })), error: null });
    },
  };
  return b;
}
const dbPath = require.resolve(path.join('..', 'src', 'config', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: { from: table }, hasSupabase: () => true } };

const app = require('../src/app');
let server; let base;
test.before(async () => { await new Promise((r) => { server = app.listen(0, r); }); base = `http://127.0.0.1:${server.address().port}/api`; });
test.after(() => server.close());

const call = async (method, p, { token, body } = {}) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const login = async (username, password) => call('POST', '/auth/login', { body: { username, password } });

test('login: wrong password and removed default password are rejected', async () => {
  assert.strictEqual((await login('admin', 'nope')).status, 401);
  assert.strictEqual((await login('admin', 'Info@1234')).status, 401);
});

test('login happy path returns token + user shape', async () => {
  const r = await login('admin', 'pw-admin');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.success, true);
  assert.ok(r.json.data.token.split('.').length === 3);
  assert.strictEqual(r.json.data.user.role, 'admin');
  assert.strictEqual(r.json.data.user.password, undefined);
  const me = await call('GET', '/auth/me', { token: r.json.data.token });
  assert.strictEqual(me.json.data.id, A);
});

test('unauthenticated requests get 401; health stays public', async () => {
  assert.strictEqual((await call('GET', '/leads')).status, 401);
  assert.strictEqual((await call('POST', '/leads', { body: {} })).status, 401);
  assert.strictEqual((await call('GET', '/leads', { token: 'garbage.token.here' })).status, 401);
  assert.strictEqual((await call('GET', '/health')).status, 200);
});

test('expired token is rejected', async () => {
  process.env.JWT_EXPIRES_IN = '1';
  const { sign } = require('../src/utils/jwt');
  const { token } = sign({ sub: A, role: 'admin' });
  delete process.env.JWT_EXPIRES_IN;
  const realNow = Date.now;
  Date.now = () => realNow() + 5000;
  try { assert.strictEqual((await call('GET', '/leads', { token })).status, 401); } finally { Date.now = realNow; }
});

test('viewer: read ok, writes 403', async () => {
  const token = (await login('view', 'pw-view')).json.data.token;
  assert.notStrictEqual((await call('GET', '/auth/me', { token })).status, 403);
  for (const [m, p] of [['POST', '/leads'], ['PUT', '/leads/x'], ['PATCH', '/leads/x/status'], ['DELETE', '/leads/x']]) {
    assert.strictEqual((await call(m, p, { token, body: {} })).status, 403, m + p);
  }
  assert.strictEqual((await call('POST', `/leads/${leads[0].id}/attachments/presign`, { token, body: {} })).status, 403);
});

test('attachment delete requires admin/management; branch_sales is blocked', async () => {
  const token = (await login('sales', 'pw-sales')).json.data.token;
  const r = await call('DELETE', `/leads/${leads[0].id}/attachments/e0000000-0000-4000-a000-000000000001`, { token });
  assert.strictEqual(r.status, 403);
});

test('branch_sales cannot see another branch lead; lead delete is by creator id', async () => {
  const sales = (await login('sales', 'pw-sales')).json.data.token;
  assert.strictEqual((await call('GET', `/leads/${leads[1].id}`, { token: sales })).status, 404);
  // not the creator -> 403
  assert.strictEqual((await call('DELETE', `/leads/${leads[2].id}`, { token: sales })).status, 403);
  // creator -> allowed
  assert.strictEqual((await call('DELETE', `/leads/${leads[0].id}`, { token: sales })).status, 200);
  // admin can delete any
  const admin = (await login('admin', 'pw-admin')).json.data.token;
  assert.strictEqual((await call('DELETE', `/leads/${leads[1].id}`, { token: admin })).status, 200);
});

test('admin-only user management', async () => {
  const sales = (await login('sales', 'pw-sales')).json.data.token;
  assert.strictEqual((await call('POST', '/users', { token: sales, body: { username: 'x' } })).status, 403);
});
