import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { hashPassword } from '../src/lib.js';

const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'k', SESSION_SECRET: 's3cret', ALLOWED_ORIGIN: 'https://cms.example' };
let calls = [];
let agent;

function mockDb() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body });
    if (u.includes('/agents?select=')) return new Response(JSON.stringify(agent ? [agent] : []), { status: 200 });
    if (u.includes('/agents?id=')) return new Response(null, { status: 204 });
    if (u.endsWith('/rpc/cms_api_cases')) return new Response(JSON.stringify({ total: 0, rows: [] }), { status: 200 });
    if (u.endsWith('/rpc/cms_api_case')) return new Response(JSON.stringify({ case: null }), { status: 200 });
    if (u.includes('/rpc/')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response('{}', { status: 500 });
  };
}

const req = (path, init = {}) => new Request('https://w.example' + path, init);
const post = (path, body, headers = {}) => req(path, { method: 'POST', body: JSON.stringify(body || {}), headers: { 'content-type': 'application/json', 'x-requested-with': 'cms', ...headers } });

test('api flow', async (t) => {
  agent = { id: 'a1', email: 'agent@example.com', display_name: 'Agent', password_hash: await hashPassword('pw-123456', 2000), role: 'agent', active: true, failed_attempts: 0, locked_until: null };
  mockDb();

  await t.test('health and unknown paths', async () => {
    assert.equal((await worker.fetch(req('/health'), env)).status, 200);
    assert.equal((await worker.fetch(req('/x'), env)).status, 404);
    assert.equal((await worker.fetch(req('/api/me'), {})).status, 500);
  });

  await t.test('no session means 401 everywhere', async () => {
    for (const p of ['/api/me', '/api/summary', '/api/cases', '/api/cases/3dd8479b-50e9-427e-885a-526590d34262']) {
      assert.equal((await worker.fetch(req(p), env)).status, 401, p);
    }
    assert.equal((await worker.fetch(post('/api/tickets/1/unlink'), env)).status, 401);
  });

  await t.test('posts without the header or from another origin are refused', async () => {
    const bare = req('/api/auth/login', { method: 'POST', body: '{}' });
    assert.equal((await worker.fetch(bare, env)).status, 403);
    assert.equal((await worker.fetch(post('/api/auth/login', {}, { origin: 'https://evil.example' }), env)).status, 403);
  });

  await t.test('wrong password, unknown user and inactive user get the same answer', async () => {
    assert.equal((await worker.fetch(post('/api/auth/login', { email: 'agent@example.com', password: 'nope' }), env)).status, 401);
    const saved = agent; agent = null;
    assert.equal((await worker.fetch(post('/api/auth/login', { email: 'ghost@example.com', password: 'x' }), env)).status, 401);
    agent = { ...saved, active: false };
    assert.equal((await worker.fetch(post('/api/auth/login', { email: 'agent@example.com', password: 'pw-123456' }), env)).status, 401);
    agent = { ...saved, locked_until: new Date(Date.now() + 60000).toISOString() };
    assert.equal((await worker.fetch(post('/api/auth/login', { email: 'agent@example.com', password: 'pw-123456' }), env)).status, 423);
    agent = saved;
  });

  let cookie;
  await t.test('login sets a session cookie that works', async () => {
    const res = await worker.fetch(post('/api/auth/login', { email: ' Agent@Example.com ', password: 'pw-123456' }, { origin: 'https://cms.example' }), env);
    assert.equal(res.status, 200);
    const set = res.headers.get('set-cookie');
    assert.match(set, /HttpOnly; Secure; SameSite=Lax/);
    cookie = set.split(';')[0];
    const me = await worker.fetch(req('/api/me', { headers: { cookie } }), env);
    assert.equal((await me.json()).email, 'agent@example.com');
  });

  await t.test('inputs are checked before they reach the database', async () => {
    calls = [];
    assert.equal((await worker.fetch(req('/api/cases/not-a-uuid', { headers: { cookie } }), env)).status, 400);
    assert.equal((await worker.fetch(post('/api/cases/3dd8479b-50e9-427e-885a-526590d34262/link', { ticket_id: 'abc' }, { cookie }), env)).status, 400);
    assert.equal(calls.length, 0);
    const res = await worker.fetch(req('/api/cases?tab=%27;drop&limit=99999&q=' + 'x'.repeat(300), { headers: { cookie } }), env);
    assert.equal(res.status, 200);
    const sent = JSON.parse(calls[0].body);
    assert.equal(sent.p_tab, 'open');
    assert.equal(sent.p_limit, 200);
    assert.equal(sent.p_q.length, 100);
  });

  await t.test('actions record who did them', async () => {
    calls = [];
    await worker.fetch(post('/api/tickets/123456/handled', {}, { cookie }), env);
    await worker.fetch(post('/api/cases/3dd8479b-50e9-427e-885a-526590d34262/link', { ticket_id: 123456 }, { cookie }), env);
    assert.equal(JSON.parse(calls[0].body).p_actor, 'agent@example.com');
    assert.equal(JSON.parse(calls[1].body).p_ticket, 123456);
    assert.equal((await worker.fetch(req('/api/cases/3dd8479b-50e9-427e-885a-526590d34262', { headers: { cookie } }), env)).status, 404);
  });
  await t.test('AI brief, steps and knowledge pass the agent and role through', async () => {
    calls = [];
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    await worker.fetch(post(`/api/cases/${id}/brief`, {}, { cookie }), env);
    await worker.fetch(post(`/api/cases/${id}/steps`, { key: 'call_member', text: 'Call', resolution: 'weird' }, { cookie }), env);
    await worker.fetch(post(`/api/cases/${id}/knowledge`, { scope: 'everything', body: 'Always ask for the invoice first.' }, { cookie }), env);
    await worker.fetch(post(`/api/knowledge/${id}/review`, { decision: 'approve' }, { cookie }), env);
    assert.ok(calls[0].url.endsWith('/rpc/cms_api_request_brief'));
    assert.equal(JSON.parse(calls[1].body).p_resolution, 'resolved');
    assert.equal(JSON.parse(calls[2].body).p_scope, 'case');
    assert.equal(JSON.parse(calls[2].body).p_role, 'agent');
    assert.equal(JSON.parse(calls[3].body).p_role, 'agent');
    assert.equal((await worker.fetch(post('/api/cases/nope/brief', {}, { cookie }), env)).status, 400);
  });
});
