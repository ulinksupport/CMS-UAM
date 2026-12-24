import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { hashPassword, pickMailbox } from '../src/lib.js';

const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'k', SESSION_SECRET: 's3cret', ALLOWED_ORIGIN: 'https://cms.example' };
let calls = [];
let agent;
let writeCheck = { allowed: false };
let createCheck = { allowed: false };
let fileAsk = {};
let fileOnly = null;
let fileVerdict = null;
let fileAtt = { name: 'invoice.pdf', size: 10, attachment_url: 'https://files.example/invoice.pdf?sig=1' };
let fileTail = '';
let fileRange = '';
let fileEnc = null;
let fdTickets = {};
let fdConvs = {};
let aiJob = { case_id: 'c', fingerprint: 'fp', model: 'm', messages: [{ role: 'user', content: 'x' }] };
let chatStart = { ok: true, model: 'm', messages: [{ role: 'user', content: 'q' }] };

function mockDb() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body });
    if (u.includes('/agents?select=')) return new Response(JSON.stringify(agent ? [agent] : []), { status: 200 });
    if (u.includes('/agents?id=')) return new Response(null, { status: 204 });
    if (u.endsWith('/rpc/cms_api_cases')) return new Response(JSON.stringify({ total: 0, rows: [] }), { status: 200 });
    if (u.endsWith('/rpc/cms_api_case')) return new Response(JSON.stringify({ case: null }), { status: 200 });
    if (u.endsWith('/rpc/cms_api_event_file')) return new Response(JSON.stringify({ ok: true, ticket_id: 123456, source_id: 'conv:77', name: 'invoice.pdf', size: 10, verdict: fileVerdict }), { status: 200 });
    if (u.includes('.freshdesk.com/api/v2/tickets/123456/conversations')) {
      return new Response(JSON.stringify([{ id: 76, attachments: [] }, { id: 77, attachments: [fileAtt] }]), { status: 200 });
    }
    if (u.startsWith('https://files.example/')) fileAsk = init.headers || {};
    if (u.startsWith('https://files.example/') && fileOnly && init.headers && init.headers['accept-encoding'] !== fileOnly) return new Response('whole file', { status: 200 });
    if (u.startsWith('https://files.example/')) return (init.headers && init.headers.range) ? new Response(fileTail, { status: 206, headers: { 'content-range': fileRange, ...(fileEnc ? { 'content-encoding': fileEnc } : {}) } }) : new Response('whole file', { status: 200 });
    if (u.endsWith('/rpc/cms_api_create_check')) return new Response(JSON.stringify(createCheck), { status: 200 });
    if (u.endsWith('/rpc/cms_api_ticket_created')) return new Response(JSON.stringify({ ok: true, linked: true }), { status: 200 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets') && init.method === 'POST') return new Response(JSON.stringify({ id: 9001 }), { status: 201 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/779') && init.method === 'PUT') return new Response(JSON.stringify({ id: 779 }), { status: 200 });
    if (u.endsWith('/rpc/cms_api_write_check_v2')) return new Response(JSON.stringify(writeCheck), { status: 200 });
    if (u.includes('.freshdesk.com/api/v2/tickets/555?include=requester')) return new Response(JSON.stringify({ id: 555, subject: 'Test', status: 2, email_config_id: 9, cc_emails: ['hr@example.com'], requester: { email: 'member@example.com' } }), { status: 200 });
    if (u.includes('.freshdesk.com/api/v2/email_configs?per_page=100')) return new Response(JSON.stringify([
      { id: 9, name: 'Insurer', reply_email: 'insurer@example.com', active: true }, { id: 10, name: 'noc@example.com', reply_email: 'noc@example.com', active: true },
      { id: 11, name: 'Shared', reply_email: 'shared@example.com', active: true }, { id: 12, name: 'Other insurer', reply_email: 'other@example.com', active: true }]), { status: 200 });
    if (u.includes('.freshdesk.com/api/v2/tickets/555/conversations')) return new Response('[]', { status: 200 });
    { const m = u.match(/freshdesk\.com\/api\/v2\/tickets\/(\d+)(\?include=requester|\/conversations\?per_page=100)$/);
      if (m && fdTickets[m[1]]) return new Response(JSON.stringify(m[2].startsWith('?') ? fdTickets[m[1]] : (fdConvs[m[1]] || [])), { status: 200 }); }
    if (u.includes('.freshdesk.com/api/v2/agents?email=')) return new Response(JSON.stringify([{ id: 42 }]), { status: 200 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/778') && init.method === 'PUT') return new Response(JSON.stringify({ description: 'Validation failed', errors: [{ field: 'custom_fields.cf_policy_number', message: 'It should be a/an String', code: 'missing_field' }, { field: 'custom_fields.cf_dental_or_vision', message: 'It should be one of these values', code: 'missing_field' }] }), { status: 400 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/777') && init && init.method === 'PUT') return new Response(JSON.stringify({ id: 777 }), { status: 200 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/555/notes')) return new Response(JSON.stringify({ id: 901, private: true }), { status: 201 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/555/reply')) return new Response(JSON.stringify({ id: 900, from_email: 'insurer@example.com', to_emails: ['member@example.com'] }), { status: 201 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/555') && init.method === 'PUT') return new Response(JSON.stringify({ id: 555, status: 5 }), { status: 200 });
    if (u.endsWith('.freshdesk.com/api/v2/tickets/555') && init.method === 'DELETE') return new Response(null, { status: 204 });
    if (u.endsWith('/rpc/cms_api_chat_start')) return new Response(JSON.stringify(chatStart), { status: 200 });
    if (u.endsWith('/rpc/cms_ai_job')) return new Response(JSON.stringify(aiJob), { status: 200 });
    if (u.startsWith('https://api.openai.com/')) {
      const sent = JSON.parse(init.body);
      if (sent.stream) {
        const sse = ['data: {"choices":[{"delta":{"content":"The claim "}}]}', '', 'data: {"choices":[{"delta":{"content":"is in assessment."}}]}', '', 'data: [DONE]', ''].join('\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: '{"chronology":[]}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    }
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

  await t.test('link suggestions and full messages', async () => {
    calls = [];
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    await worker.fetch(post(`/api/suggestions/${id}/accept`, {}, { cookie }), env);
    await worker.fetch(post(`/api/suggestions/${id}/reject`, {}, { cookie }), env);
    assert.equal(JSON.parse(calls[0].body).p_decision, 'accept');
    assert.equal(JSON.parse(calls[1].body).p_decision, 'reject');
    assert.equal(JSON.parse(calls[1].body).p_actor, 'agent@example.com');
    assert.equal((await worker.fetch(post('/api/suggestions/x/accept', {}, { cookie }), env)).status, 400);
    assert.equal((await worker.fetch(post(`/api/suggestions/${id}/delete`, {}, { cookie }), env)).status, 404);
    assert.equal((await worker.fetch(req(`/api/events/${id}`, { headers: { cookie } }), env)).status, 200);
    assert.equal((await worker.fetch(req(`/api/events/${id}`), env)).status, 401);
  });

  await t.test('chat streams the answer, saves it, and is off without a key', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    calls = [];
    const off = await worker.fetch(post(`/api/cases/${id}/chat`, { question: 'Where is this claim?' }, { cookie }), env);
    assert.equal((await off.json()).ok, false);
    assert.equal(calls.length, 0);

    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    const on = { ...env, OPENAI_API_KEY: 'sk-test' };
    const res = await worker.fetch(post(`/api/cases/${id}/chat`, { question: 'Where is this claim?' }, { cookie }), on, ctx);
    assert.equal(await res.text(), 'The claim is in assessment.');
    await Promise.all(pending);
    const saved = calls.find((c) => c.url.endsWith('/rpc/cms_api_chat_save'));
    assert.equal(JSON.parse(saved.body).p_answer, 'The claim is in assessment.');
    assert.equal(JSON.parse(calls[0].body).p_actor, 'agent@example.com');

    chatStart = { ok: false, error: 'Too many questions in a minute. Wait a moment and ask again.' };
    calls = [];
    const limited = await worker.fetch(post(`/api/cases/${id}/chat`, { question: 'again' }, { cookie }), on, ctx);
    assert.equal((await limited.json()).ok, false);
    assert.ok(!calls.some((c) => c.url.startsWith('https://api.openai.com/')));
    chatStart = { ok: true, model: 'm', messages: [] };
  });

  await t.test('with a key, a brief is written straight away', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    calls = [];
    const pending = [];
    const res = await worker.fetch(post(`/api/cases/${id}/brief`, {}, { cookie }), { ...env, OPENAI_API_KEY: 'sk-test' }, { waitUntil: (p) => pending.push(p) });
    assert.equal((await res.json()).mode, 'now');
    await Promise.all(pending);
    const saved = calls.find((c) => c.url.endsWith('/rpc/cms_ai_save'));
    assert.equal(JSON.parse(saved.body).p_fingerprint, 'fp');
  });

  await t.test('each model family gets the settings it accepts, and Refresh asks for every email and the stages', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    const on = { ...env, OPENAI_API_KEY: 'sk-test' };
    const keepJob = aiJob, keepChat = chatStart;
    const run = async (kind, model) => {
      const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'x' }];
      aiJob = { case_id: 'c', fingerprint: 'fp', model, messages }; chatStart = { ok: true, model, messages };
      calls = []; const pending = [];
      const res = await worker.fetch(post(`/api/cases/${id}/${kind}`, { question: 'Where is it?' }, { cookie }), on, { waitUntil: (p) => pending.push(p) });
      await res.text(); await Promise.all(pending);
      return JSON.parse(calls.find((c) => c.url.startsWith('https://api.openai.com/')).body);
    };
    const b4 = await run('brief', 'gpt-4.1'), b6 = await run('brief', 'gpt-6-luna'), c4 = await run('chat', 'gpt-4.1'), c6 = await run('chat', 'gpt-6-luna');
    aiJob = keepJob; chatStart = keepChat;
    assert.deepEqual([b4.temperature, b4.max_tokens, b4.reasoning_effort], [0.2, 8000, undefined]);
    assert.deepEqual([b6.temperature, b6.max_tokens, b6.reasoning_effort, b6.max_completion_tokens], [undefined, undefined, 'low', 8000]);
    assert.match(b6.messages[0].content, /^rules\n[\s\S]*EVERY-EMAIL RULE[\s\S]*STAGES/);
    assert.equal(b6.messages[1].content, 'x');
    assert.deepEqual([c4.temperature, c4.reasoning_effort, c4.stream], [0.2, undefined, true]);
    assert.deepEqual([c6.temperature, c6.reasoning_effort, c6.stream], [undefined, 'none', true]);
    assert.equal(c6.messages[0].content, 'rules');
  });

  await t.test('files open through a fresh Freshdesk link, only when signed in and switched on', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    assert.equal((await worker.fetch(req(`/api/events/${id}/files/0`), env)).status, 401);
    assert.equal((await worker.fetch(req(`/api/events/${id}/files/0`, { headers: { cookie } }), env)).status, 503);
    calls = [];
    const res = await worker.fetch(req(`/api/events/${id}/files/0`, { headers: { cookie } }), { ...env, FRESHDESK_API_KEY: 'fd-key' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://files.example/invoice.pdf?sig=1');
    assert.equal(JSON.parse(calls[0].body).p_actor, 'agent@example.com');
    assert.ok(calls.filter((c) => c.url.includes('freshdesk.com')).every((c) => c.method === 'GET'));
  });

  await t.test('writing to Freshdesk is refused unless the database allows the ticket', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: false };
    calls = [];
    const no = await (await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there' }, { cookie }), on)).json();
    assert.equal(no.ok, false);
    assert.equal((await (await worker.fetch(post('/api/tickets/555/status', { status: 5 }, { cookie }), on)).json()).ok, false);
    assert.ok(!calls.some((c) => c.url.includes('freshdesk.com')));
    assert.equal((await (await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there' }, { cookie }), env)).json()).ok, false);
  });

  await t.test('a reply goes from the ticket own mailbox, then the status is set, and both are logged', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, reply_enabled: true, test: false, statuses: [{ code: 5, label: 'Closed' }, { code: 23, label: 'JD1-Pending Doc' }], closed_status: 5, status_code: 2, reply_agent_email: 'shared@example.com', footers: { 'insurer@example.com': 'Standard notice.' } };
    const compose = await (await worker.fetch(req('/api/tickets/555/compose', { headers: { cookie } }), on)).json();
    assert.equal(compose.from, 'insurer@example.com');
    assert.equal(compose.to, 'member@example.com');
    calls = [];
    const res = await (await worker.fetch(post('/api/tickets/555/reply', { body: 'Dear Valued Customer,\n\n\n\n\nLine <one>\nLine two', cc: ['hr@example.com'], status: 5, from: 'evil@example.com' }, { cookie }), on)).json();
    assert.equal(res.ok, true);
    assert.equal(res.status.ok, true);
    const sent = JSON.parse(calls.find((c) => c.url.endsWith('/tickets/555/reply')).body);
    assert.equal(sent.from_email, 'insurer@example.com');
    assert.equal(sent.user_id, 42);
    assert.deepEqual(sent.cc_emails, ['hr@example.com']);
    assert.ok(sent.body.includes('&lt;one&gt;') && !sent.body.includes('<one>'));
    assert.ok(sent.body.endsWith('Standard notice.</div></div>'));
    assert.ok(!sent.body.includes('<div><br></div><div><br></div>'), 'no run of blank lines');
    assert.ok(sent.body.includes('<div>Thank you and Best Regards,</div><div>'), 'sign-off added');

    assert.equal(compose.footer, 'Standard notice.');
    assert.equal(JSON.parse(calls.find((c) => c.method === 'PUT').body).status, 5);
    assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cms_api_write_log')).length, 2);
    const bad = await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there', cc: ['not-an-address'] }, { cookie }), on);
    assert.equal(bad.status, 400);
    assert.equal((await (await worker.fetch(post('/api/tickets/555/status', { status: 77 }, { cookie }), on)).json()).ok, false);
    await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there.\n\nBest regards,\nSomeone Else' }, { cookie }), on);
    const signed = JSON.parse(calls.filter((c) => c.url.endsWith('/tickets/555/reply')).pop().body);
    assert.equal(signed.body.split('egards,').length, 2, 'a reply that is already signed is not signed twice');
  });

  await t.test('the reply address follows the team: last reply, then the ticket mailbox, then the insurer rule', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    const rule = { allowed: ['Insurer@example.com', 'noc@example.com'], default: 'insurer@example.com', by_type: { NOC: 'noc@example.com' }, footer: 'Insurer notice.' };
    writeCheck = { allowed: true, reply_enabled: true, test: false, statuses: [], closed_status: 5, status_code: 2, mailbox_rule: rule, footers: { 'shared@example.com': 'Shared notice.' } };
    const base = { subject: 'S', status: 2, cc_emails: [], requester: { email: 'member@example.com' } };
    fdTickets = {
      601: { ...base, id: 601, type: 'NOC', email_config_id: null },             // made by hand, never answered: the usual NOC address
      602: { ...base, id: 602, type: 'LOG', email_config_id: null },             // made by hand: the insurer's usual address
      603: { ...base, id: 603, type: 'Complaints', email_config_id: 11 },        // arrived on the shared mailbox: still the insurer's address
      604: { ...base, id: 604, type: 'Complaints', email_config_id: null },      // the team already answered from the NOC address
      605: { ...base, id: 605, type: 'LOG', email_config_id: 9 },                // someone once answered from another insurer's address: ignored
      606: { ...base, id: 606, type: 'NOC', email_config_id: 9 },                // arrived on the insurer mailbox: stays there
    };
    fdConvs = {
      604: [{ incoming: false, private: false, from_email: '"Insurer" <insurer@example.com>' }, { incoming: true, private: false, from_email: 'member@example.com' }, { incoming: false, private: false, from_email: 'noc@example.com' }, { incoming: false, private: true, from_email: null }],
      605: [{ incoming: false, private: false, from_email: '"Other" <other@example.com>' }],
    };
    const want = { 601: ['noc@example.com', 'rule'], 602: ['insurer@example.com', 'rule'], 603: ['insurer@example.com', 'rule'], 604: ['noc@example.com', 'earlier'], 605: ['insurer@example.com', 'ticket'], 606: ['insurer@example.com', 'ticket'] };
    for (const id of Object.keys(want)) {
      const c = await (await worker.fetch(req(`/api/tickets/${id}/compose`, { headers: { cookie } }), on)).json();
      assert.deepEqual([c.from, c.from_why], want[id], `ticket ${id}`);
      assert.equal(c.footer, 'Insurer notice.', 'the footer follows the insurer, not the mailbox');
    }
    // No address on the allowed list exists in Freshdesk: nothing is sent.
    writeCheck = { ...writeCheck, mailbox_rule: { allowed: ['gone@example.com'], default: 'gone@example.com' } };
    assert.equal((await (await worker.fetch(req('/api/tickets/602/compose', { headers: { cookie } }), on)).json()).from, null);
    calls = [];
    const no = await (await worker.fetch(post('/api/tickets/602/reply', { body: 'Hello there' }, { cookie }), on)).json();
    assert.equal(no.ok, false);
    assert.ok(!calls.some((c) => c.url.endsWith('/reply')));
    // Without a rule for the insurer the ticket's own mailbox is used, and a hand-made ticket has none.
    assert.equal(pickMailbox({ rule: null, boxes: new Map(), ticketBox: null, earlier: 'insurer@example.com', type: 'LOG' }), null);
    fdTickets = {}; fdConvs = {};
  });

  await t.test('no email leaves the CMS while replies are drafts only', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' }, keep = writeCheck;
    for (const flag of [undefined, false, null, 'true']) {
      writeCheck = { allowed: true, test: true, statuses: [], closed_status: 5, reply_enabled: flag };
      calls = [];
      const res = await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there, this is a reply.' }, { cookie }), on);
      assert.equal(res.status, 403);
      assert.match((await res.json()).error, /not sent from the CMS/);
      assert.ok(!calls.some((c) => c.url.includes('freshdesk.com')));
    }
    writeCheck = keep;
  });

  await t.test('the SLA page and case card need a session and pass only checked values', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    assert.equal((await worker.fetch(req('/api/sla'), env)).status, 401);
    calls = [];
    await worker.fetch(req('/api/sla?insurer=aya_sompo&days=7', { headers: { cookie } }), env);
    await worker.fetch(req('/api/sla?insurer=x%27;drop&days=9999', { headers: { cookie } }), env);
    const sent = calls.filter((c) => c.url.endsWith('/rpc/cms_api_sla')).map((c) => JSON.parse(c.body));
    assert.deepEqual(sent, [{ p_insurer: 'aya_sompo', p_days: 7 }, { p_insurer: null, p_days: 30 }]);
    assert.equal((await worker.fetch(req('/api/cases/nope/sla', { headers: { cookie } }), env)).status, 400);
    calls = [];
    await worker.fetch(req(`/api/cases/${id}/sla`, { headers: { cookie } }), env);
    assert.equal(JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_sla_case')).body).p_case, id);
  });

  await t.test('member history and joined cases', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262';
    calls = [];
    assert.equal((await worker.fetch(req(`/api/cases/${id}/related`, { headers: { cookie } }), env)).status, 200);
    assert.ok(calls.some((c) => c.url.endsWith('/rpc/cms_api_member_cases') && JSON.parse(c.body).p_case === id));
    assert.equal((await worker.fetch(req('/api/cases/not-a-case/related', { headers: { cookie } }), env)).status, 400);
    assert.equal((await worker.fetch(req(`/api/cases/${id}/related`), env)).status, 401);
    const gone = await worker.fetch(req(`/api/cases/${id}`, { headers: { cookie } }), env);
    assert.equal(gone.status, 404);
    assert.ok('moved_to' in (await gone.json()));
    assert.ok(calls.some((c) => c.url.endsWith('/rpc/cms_api_case_moved')));
  });

  await t.test('an internal note is private, signed, logged, and off until switched on', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, test: false, notes: false, statuses: [], closed_status: 5, reply_agent_email: 'shared@example.com' };
    calls = [];
    const off = await (await worker.fetch(post('/api/tickets/555/note', { body: 'Documents complete.' }, { cookie }), on)).json();
    assert.equal(off.ok, false);
    assert.ok(!calls.some((c) => c.url.endsWith('/tickets/555/notes')));
    writeCheck = { ...writeCheck, notes: true };
    assert.equal((await worker.fetch(post('/api/tickets/555/note', { body: ' ' }, { cookie }), on)).status, 400);
    calls = [];
    const ok = await (await worker.fetch(post('/api/tickets/555/note', { body: 'Documents <complete>.\n\n\n\nPassed to JD2.' }, { cookie }), on)).json();
    assert.equal(ok.ok, true);
    const sent = JSON.parse(calls.find((c) => c.url.endsWith('/tickets/555/notes')).body);
    assert.equal(sent.private, true);
    assert.equal(sent.user_id, 42);
    assert.ok(sent.body.includes('Documents &lt;complete&gt;.') && sent.body.includes('(from the CMS)') && !sent.body.includes('<br></div><div><br></div><div><br>'));
    assert.ok(!('notify_emails' in sent));
    const log = JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_write_log')).body);
    assert.equal(log.p_action, 'note');
    assert.equal(log.p_ok, true);
    assert.equal((await worker.fetch(post('/api/tickets/555/note', { body: 'x y' }), on)).status, 401);
  });

  await t.test('no email reply is offered or sent on a provider-portal notice', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, reply_enabled: true, test: false, statuses: [], closed_status: 5, no_reply_reason: 'Portal notice.' };
    calls = [];
    const c = await (await worker.fetch(req('/api/tickets/555/compose', { headers: { cookie } }), on)).json();
    assert.equal(c.ok, false); assert.equal(c.no_reply, true); assert.equal(c.error, 'Portal notice.');
    const r = await (await worker.fetch(post('/api/tickets/555/reply', { body: 'Hello there' }, { cookie }), on)).json();
    assert.equal(r.ok, false);
    assert.ok(!calls.some((x) => x.url.includes('freshdesk.com')));
  });

  await t.test('only the five closing fields can be filled in, with checked values', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, test: false, fields: false, statuses: [], closed_status: 5 };
    const call = async (fields) => { const r = await worker.fetch(post('/api/tickets/777/fields', { fields }, { cookie }), on); return { status: r.status, d: await r.json() }; };
    assert.equal((await call({ cf_dental_or_vision: 'None' })).d.ok, false);
    writeCheck = { ...writeCheck, fields: true };
    for (const bad of [{ status: 5 }, { cf_member_name: 'X' }, { cf_dental_or_vision: 'Maybe' }, { cf_claim_submitted_date: '2026-13-40' }, { cf_claim_submitted_date: '2099-01-01' }, { cf_no_of_documents: '-2' }, {}]) {
      calls = [];
      assert.equal((await call(bad)).status, 400, JSON.stringify(bad));
      assert.ok(!calls.some((c) => c.url.includes('freshdesk.com')));
    }
    calls = [];
    const ok = await call({ cf_dental_or_vision: 'None', cf_claim_submitted_date: '2026-11-03', cf_no_of_documents: '4' });
    assert.equal(ok.d.ok, true);
    const put = calls.find((c) => c.url.endsWith('/tickets/777'));
    assert.deepEqual(JSON.parse(put.body), { custom_fields: { cf_dental_or_vision: 'None', cf_claim_submitted_date: '2026-11-03', cf_no_of_documents: 4 } });
    assert.equal(JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_write_log')).body).p_action, 'fields');
  });

  await t.test('a refused close names the fields to fill in, in plain words', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, test: false, fields: true, statuses: [{ code: 5, label: 'Closed' }], closed_status: 5 };
    const r = await worker.fetch(post('/api/tickets/778/status', { status: 5 }, { cookie }), on);
    const d = await r.json();
    assert.equal(d.ok, false);
    assert.deepEqual(d.missing, ['Policy Number', 'Dental or Vision']);
    assert.equal(d.can_fill, true);
    assert.match(d.error, /until these are filled in: Policy Number, Dental or Vision\./);
    assert.ok(!/custom_fields|400/.test(d.error));
  });

  await t.test('a whole file goes straight to the browser; an empty or cut-off one is explained in plain HTML', async () => {
    const id = '3dd8479b-50e9-427e-885a-526590d34262', on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    const open = async () => { calls = []; const r = await worker.fetch(req(`/api/events/${id}/files/0`, { headers: { cookie } }), on); return { status: r.status, loc: r.headers.get('location'), text: r.status === 200 ? await r.text() : '' }; };
    const ranged = () => calls.filter((c) => c.url.startsWith('https://files.example/')).length;
    fileAtt = { name: 'Discharge <1>.pdf', size: 0, content_type: 'application/pdf', attachment_url: 'https://files.example/a.pdf?sig=1' };
    let r = await open();
    assert.equal(r.status, 200); assert.match(r.text, /empty in Freshdesk/); assert.match(r.text, /Discharge &lt;1&gt;\.pdf/); assert.equal(ranged(), 0);
    assert.ok(!/<style|style=|<iframe|<img|<script/.test(r.text));
    fileAtt = { name: 'scan.pdf', size: 24111153, content_type: 'application/pdf', attachment_url: 'https://files.example/scan.pdf?sig=1' };
    fileTail = 'stream of bytes with no end marker'; fileRange = 'bytes 24109105-24111152/24111153'; fileEnc = null;
    r = await open();
    assert.equal(fileAsk['accept-encoding'], 'identity'); // without this the file host sends compressed bytes and the check is blind
    assert.equal(r.status, 200); assert.match(r.text, /incomplete in Freshdesk/); assert.match(r.text, /23\.0 MB/); assert.match(r.text, /href="https:\/\/files\.example\/scan\.pdf\?sig=1"/);
    assert.ok(!/<style|style=|<iframe|<img|<script/.test(r.text));
    // an admin can ask how the file was judged; nobody else can
    let why = await worker.fetch(req(`/api/events/${id}/files/0?why=1`, { headers: { cookie } }), on);
    assert.match(await why.text(), /incomplete in Freshdesk/); // an ordinary agent just gets the normal page
    agent.role = 'admin';
    const adminIn = await worker.fetch(post('/api/auth/login', { email: 'agent@example.com', password: 'pw-123456' }, { origin: 'https://cms.example' }), env);
    agent.role = 'agent';
    const adminCookie = adminIn.headers.get('set-cookie').split(';')[0];
    why = await worker.fetch(req(`/api/events/${id}/files/0?why=1`, { headers: { cookie: adminCookie } }), on);
    assert.equal(why.status, 200); const w = await why.json();
    assert.equal(w.verdict, 'cut_off'); assert.equal(w.seen.status, 206); assert.equal(w.seen.judged, true); assert.equal(w.build, 44); assert.ok(!JSON.stringify(w).includes('files.example'));
    // a stored answer is used as it is, without asking the file host at all: whole even though the slice says cut off...
    fileVerdict = 'ok'; r = await open(); assert.equal(r.status, 302); assert.equal(ranged(), 0);
    // ...and cut off even when the file host would hand back the whole file
    fileVerdict = 'cut_off'; fileOnly = 'nothing-gets-through';
    r = await open(); assert.equal(r.status, 200); assert.match(r.text, /incomplete in Freshdesk/); assert.equal(ranged(), 0);
    // with no stored answer and a file host that ignores the range, the file is simply opened
    fileVerdict = null; r = await open(); assert.equal(r.status, 302); assert.equal(ranged(), 1);
    fileOnly = null;
    // a live judgement is kept for next time
    const kept = []; calls = [];
    await worker.fetch(req(`/api/events/${id}/files/0`, { headers: { cookie } }), on, { waitUntil: (p) => kept.push(p) });
    await Promise.all(kept);
    const saved = calls.find((c) => c.url.endsWith('/rpc/cms_file_check_save'));
    assert.ok(saved); assert.equal(JSON.parse(saved.body).p_rows[0].verdict, 'cut_off'); assert.equal(JSON.parse(saved.body).p_by, 'cms');
    // the same slice from a compressed file proves nothing, so the file is simply opened
    fileEnc = 'gzip'; fileRange = 'bytes 20000000-20002047/20002048';
    r = await open(); assert.equal(r.status, 302); assert.equal(r.loc, 'https://files.example/scan.pdf?sig=1');
    // a whole PDF, a picture and a Word file all go straight to the browser
    fileEnc = null; fileRange = 'bytes 24109105-24111152/24111153'; fileTail = 'trailer\nstartxref\n123\n%%EOF\n';
    r = await open(); assert.equal(r.status, 302);
    fileAtt = { name: 'photo.jpg', size: 500000, content_type: 'image/jpeg', attachment_url: 'https://files.example/photo.jpg?sig=1' };
    r = await open(); assert.equal(r.status, 302); assert.equal(ranged(), 0);
    fileAtt = { name: 'letter.docx', size: 40000, content_type: 'application/msword', attachment_url: 'https://files.example/letter.docx?sig=1' };
    r = await open(); assert.equal(r.status, 302);
    fileAtt = { name: 'invoice.pdf', size: 10, attachment_url: 'https://files.example/invoice.pdf?sig=1' };
  });

  await t.test('a new ticket needs a known insurer and type, a person to send it for, and the switch on', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    const good = { insurer: 'aya_sompo', type: 'Complaints', name: 'Sample Member', email: 'm@example.com', subject: 'Called about a claim', details: 'Asked when the payment arrives.\n<b>bold</b>', policy: 'P-1', case_id: '00000000-0000-4000-8000-000000000001' };
    const call = async (b) => { const r = await worker.fetch(post('/api/tickets/new', b, { cookie }), on); return { status: r.status, d: await r.json() }; };
    const made = () => calls.filter((c) => c.url.endsWith('.freshdesk.com/api/v2/tickets') && c.method === 'POST');
    createCheck = { allowed: false, insurers: [] };
    calls = []; assert.equal((await call(good)).d.ok, false); assert.equal(made().length, 0);
    createCheck = { enabled: false, allowed: true, insurers: [] };
    calls = []; assert.equal((await call(good)).d.ok, false); assert.equal(made().length, 0);
    createCheck = { enabled: true, allowed: true, test: false, insurers: [{ key: 'aya_sompo', name: 'AYA SOMPO', group_id: 77, types: ['Complaints', 'LOG'] }] };
    for (const bad of [{ ...good, insurer: 'nobody' }, { ...good, type: 'P.Portal New Case' }, { ...good, email: '', phone: '' }, { ...good, email: 'not an address' }, { ...good, name: '' }, { ...good, details: '' }, { ...good, case_id: 'x' }, { ...good, email: '', phone: 'call me' }]) {
      calls = []; assert.equal((await call(bad)).d.ok === true, false, JSON.stringify(bad)); assert.equal(made().length, 0);
    }
    calls = [];
    const ok = await call(good);
    assert.deepEqual(ok.d, { ok: true, ticket: 9001, linked: true, test: false });
    const sent = JSON.parse(made()[0].body);
    assert.equal(sent.group_id, 77); assert.equal(sent.type, 'Complaints'); assert.equal(sent.source, 3); assert.equal(sent.email, 'm@example.com');
    assert.deepEqual(sent.custom_fields, { cf_member_name: 'Sample Member', cf_policy_number: 'P-1' });
    assert.ok(sent.description.includes('&lt;b&gt;bold&lt;/b&gt;') && sent.description.includes('Created in the CMS by'));
    const log = JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_write_log')).body);
    assert.equal(log.p_action, 'create'); assert.ok(!JSON.stringify(log.p_detail).includes('Sample Member'));
    assert.ok(!calls.some((c) => c.url.endsWith('/rpc/cms_api_write_test')));
    // a phone number alone is enough
    calls = []; assert.equal((await call({ ...good, email: '', phone: '+95 9 123 456 789' })).d.ok, true); assert.equal(JSON.parse(made()[0].body).phone, '+95 9 123 456 789');
  });

  await t.test('a ticket type can only be changed to one the insurer uses, when switched on', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    const call = async (type) => { const r = await worker.fetch(post('/api/tickets/779/type', { type }, { cookie }), on); return { status: r.status, d: await r.json() }; };
    writeCheck = { allowed: true, test: false, type_change: false, types: ['LOG', 'Complaints'], ticket_type: 'LOG', statuses: [], closed_status: 5 };
    assert.equal((await call('Complaints')).d.ok, false);
    writeCheck = { ...writeCheck, type_change: true };
    calls = []; assert.equal((await call('Voided')).status, 400); assert.equal((await call('LOG')).status, 400);
    assert.ok(!calls.some((c) => c.url.includes('freshdesk.com')));
    calls = []; assert.equal((await call('Complaints')).d.ok, true);
    assert.deepEqual(JSON.parse(calls.find((c) => c.url.endsWith('/tickets/779')).body), { type: 'Complaints' });
    assert.equal(JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_write_log')).body).p_action, 'type');
  });

  await t.test('a ticket update changes only what was asked and keeps every other tag', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' }, keep = globalThis.fetch;
    let tags = ['Case Closed', 'AYA Sompo 1st reminder'], answer = null;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).endsWith('/api/v2/ticket_fields')) return new Response(JSON.stringify([{ name: 'status', required_for_closure: true }, { name: 'cf_case_uploaded_by', label: 'Case Uploaded By', required_for_closure: true, choices: ['Staff One', 'Staff Two'] },
        { name: 'cf_claim_number', label: 'Claim Number', required_for_closure: false }, { name: 'cf_secret', label: 'Secret', required_for_closure: true }, { name: 'cf_other', label: 'Other Thing', required_for_closure: true }]), { status: 200 });
      if (!String(url).endsWith('.freshdesk.com/api/v2/tickets/888')) return keep(url, init);
      calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
      if (init.method === 'PUT') return answer || new Response(JSON.stringify({ id: 888 }), { status: 200 });
      return tags ? new Response(JSON.stringify({ id: 888, status: 23, priority: 3, type: 'LOG', tags, custom_fields: { cf_claim_number: 'C-1', cf_secret: 'x' } }), { status: 200 }) : new Response('{}', { status: 500 });
    };
    const call = async (b) => { calls = []; const r = await worker.fetch(post('/api/tickets/888/update', b, { cookie }), on); return { status: r.status, d: await r.json() }; };
    const puts = () => calls.filter((c) => c.method === 'PUT').map((c) => JSON.parse(c.body));
    const log = () => JSON.parse(calls.find((c) => c.url.endsWith('/rpc/cms_api_write_log')).body);
    writeCheck = { allowed: true, updates: false, fields: true, type_change: true, types: ['LOG', 'Complaints'], statuses: [{ code: 23, label: 'JD1-Pending Doc' }, { code: 5, label: 'Closed' }], closed_status: 5 };
    assert.equal((await call({ priority: 4 })).d.ok, false); assert.equal(puts().length, 0);
    assert.equal((await (await worker.fetch(req('/api/tickets/888/edit', { headers: { cookie } }), on)).json()).ok, false);
    writeCheck.updates = true;
    for (const bad of [{}, { status: 999 }, { priority: 9 }, { type: 'Nope' }, { fields: { cf_secret: 'x' } }, { fields: { constructor: 'x' } }, { fields: { cf_member_name: ' ' } }, { fields: { cf_company_name: 'x'.repeat(201) } }, { fields: { cf_treatment_date: '2026-02-31' } }, { fields: { cf_claim_amount: '-5' } }, { add_tags: ['a,b'] }, { add_tags: ['x'.repeat(33)] }, { add_tags: [5] }, { add_tags: ['Case Closed'] }]) {
      assert.equal((await call(bad)).status, 400, JSON.stringify(bad)); assert.equal(puts().length, 0);
    }
    const edit = await (await worker.fetch(req('/api/tickets/888/edit', { headers: { cookie } }), on)).json();
    assert.equal(edit.status, 23); assert.equal(edit.fields.cf_claim_number, 'C-1'); assert.ok(!('cf_secret' in edit.fields)); assert.deepEqual(edit.tags, tags);
    assert.deepEqual(edit.required, ['cf_case_uploaded_by']); assert.deepEqual(edit.choices, { cf_case_uploaded_by: ['Staff One', 'Staff Two'] }); assert.deepEqual(edit.required_elsewhere, ['Other Thing']);
    // tags: the current list is read first, so nothing else is lost; adding one that is there under other capitals does nothing
    assert.equal((await call({ add_tags: ['VIP', 'case closed'], remove_tags: ['aya sompo 1st reminder', 'not there'] })).d.ok, true);
    assert.deepEqual(puts(), [{ tags: ['Case Closed', 'VIP'] }]);
    assert.deepEqual(log().p_detail, { changes: { tags_added: ['VIP'], tags_removed: ['AYA Sompo 1st reminder'] } });
    // everything in one change, and the log never holds what was typed in a field
    assert.equal((await call({ status: 5, priority: 4, type: 'Complaints', fields: { cf_claim_number: '2612110049', cf_claim_amount: '120,000' } })).d.ok, true);
    assert.deepEqual(puts(), [{ status: 5, priority: 4, type: 'Complaints', custom_fields: { cf_claim_number: '2612110049', cf_claim_amount: 120000 } }]);
    assert.equal(log().p_action, 'update'); assert.ok(!JSON.stringify(log()).includes('2612110049'));
    // when the current tags cannot be read, nothing is written
    tags = null; assert.equal((await call({ add_tags: ['VIP'] })).d.ok, false); assert.equal(puts().length, 0); tags = [];
    answer = new Response(JSON.stringify({ errors: [{ field: 'custom_fields.cf_policy_number' }] }), { status: 400 });
    assert.deepEqual((await call({ status: 5 })).d.missing, ['Policy Number']);
    globalThis.fetch = keep;
  });

  await t.test('SLA alerts and patterns need a session, pass checked values, and record who handled an alert', async () => {
    for (const p of ['/api/sla/alerts', '/api/sla/patterns', '/api/sla/late']) assert.equal((await worker.fetch(req(p), env)).status, 401);
    calls = [];
    await worker.fetch(req('/api/sla/alerts?insurer=jti', { headers: { cookie } }), env);
    await worker.fetch(req('/api/sla/patterns?insurer=x%27&days=5', { headers: { cookie } }), env);
    await worker.fetch(post('/api/sla/alerts/12/handled', { note: '  Called   the hospital ' }, { cookie }), env);
    const sent = (fn) => JSON.parse(calls.find((c) => c.url.endsWith('/rpc/' + fn)).body);
    assert.deepEqual(sent('cms_api_sla_alerts'), { p_insurer: 'jti' });
    assert.deepEqual(sent('cms_api_sla_patterns'), { p_insurer: null, p_days: 30 });
    await worker.fetch(req('/api/sla/late?insurer=aya_sompo&days=7&rule=aya_processing_t3&type=Dental%20Care', { headers: { cookie } }), env);
    assert.deepEqual(sent('cms_api_sla_late'), { p_insurer: 'aya_sompo', p_days: 7, p_rule: 'aya_processing_t3', p_type: 'Dental Care' });
    calls = calls.filter((c) => !c.url.endsWith('/rpc/cms_api_sla_late'));
    await worker.fetch(req("/api/sla/late?rule=x';--&type=%3Cb%3E&days=1", { headers: { cookie } }), env);
    assert.deepEqual(sent('cms_api_sla_late'), { p_insurer: null, p_days: 30, p_rule: null, p_type: null });
    const ack = sent('cms_api_sla_ack'); assert.equal(ack.p_id, 12); assert.equal(ack.p_note, 'Called the hospital'); assert.equal(ack.p_undo, false); assert.ok(ack.p_actor.includes('@'));
  });

  await t.test('only a listed test ticket can be deleted, and finding tickets by email is for admins', async () => {
    const on = { ...env, FRESHDESK_API_KEY: 'fd-key' };
    writeCheck = { allowed: true, test: false, statuses: [] };
    assert.equal((await worker.fetch(post('/api/tickets/555/delete-test', {}, { cookie }), on)).status, 403);
    assert.equal((await worker.fetch(req('/api/fd/find?email=someone@example.com', { headers: { cookie } }), on)).status, 403);
    assert.equal((await worker.fetch(post('/api/fd/test-ticket', { email: 'someone@example.com' }, { cookie }), on)).status, 403);
  });
});
