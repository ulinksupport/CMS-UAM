// Myanmar CMS API. Sits between the dashboard and MyanmarDB.
// It checks the agent's login, then calls the cms_api_* database functions with the service key.
// It never talks to Freshdesk: the CMS is read-only towards Freshdesk, and replies are sent from Freshdesk itself.

import { verifyPassword, signSession, readSession, parseCookies } from './lib.js';

const COOKIE = 'cms_session';
const SESSION_HOURS = 12;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const TABS = new Set(['all', 'open', 'needs_reply', 'complaints', 'unlinked', 'overdue', 'closed']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function configured(env) {
  return env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY && env.SESSION_SECRET;
}

async function db(env, path, init = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) {
    console.log('db error', path.split('?')[0], res.status);
    throw new Error('database request failed');
  }
  return body;
}

const rpc = (env, fn, args) => db(env, `rpc/${fn}`, { method: 'POST', body: JSON.stringify(args || {}) });

async function login(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password || email.length > 200 || password.length > 200) return json({ error: 'invalid_login' }, 401);

  if (env.LOGIN_LIMITER) {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const { success } = await env.LOGIN_LIMITER.limit({ key: `${ip}:${email}` });
    if (!success) return json({ error: 'too_many_attempts' }, 429);
  }

  const rows = await db(env, `agents?select=id,email,display_name,password_hash,role,active,failed_attempts,locked_until&email=eq.${encodeURIComponent(email)}&limit=1`);
  const agent = rows && rows[0];
  // Same answer whether the account exists or not.
  if (!agent || !agent.active) return json({ error: 'invalid_login' }, 401);
  if (agent.locked_until && new Date(agent.locked_until) > new Date()) return json({ error: 'locked' }, 423);

  const ok = await verifyPassword(password, agent.password_hash);
  if (!ok) {
    const failed = (agent.failed_attempts || 0) + 1;
    const patch = { failed_attempts: failed };
    if (failed >= MAX_FAILED) {
      patch.locked_until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
      patch.failed_attempts = 0;
    }
    await db(env, `agents?id=eq.${agent.id}`, { method: 'PATCH', body: JSON.stringify(patch), headers: { prefer: 'return=minimal' } });
    return json({ error: 'invalid_login' }, 401);
  }

  await db(env, `agents?id=eq.${agent.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ failed_attempts: 0, locked_until: null, last_login_at: new Date().toISOString() }),
    headers: { prefer: 'return=minimal' },
  });
  const exp = Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600;
  const token = await signSession({ sub: agent.id, email: agent.email, name: agent.display_name || agent.email, role: agent.role, exp }, env.SESSION_SECRET);
  return json({ name: agent.display_name || agent.email, role: agent.role }, 200, {
    'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}`,
  });
}

function originAllowed(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // same-origin requests through the Vercel rewrite may carry none
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  return allowed.includes(origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (path === '/health') return json({ ok: true });
    if (!path.startsWith('/api')) return json({ error: 'not_found' }, 404);
    if (!configured(env)) return json({ error: 'not_configured' }, 500);

    try {
      if (request.method !== 'GET') {
        // Blocks cross-site form posts: a browser cannot add this header without a CORS preflight.
        if (request.headers.get('x-requested-with') !== 'cms' || !originAllowed(request, env)) return json({ error: 'forbidden' }, 403);
      }

      if (path === '/api/auth/login' && request.method === 'POST') return await login(request, env);
      if (path === '/api/auth/logout' && request.method === 'POST') {
        return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
      }

      const session = await readSession(parseCookies(request.headers.get('cookie'))[COOKIE], env.SESSION_SECRET);
      if (!session) return json({ error: 'unauthorized' }, 401);
      const actor = session.email;

      if (path === '/api/me' && request.method === 'GET') return json({ name: session.name, role: session.role, email: session.email });

      if (path === '/api/summary' && request.method === 'GET') {
        return json(await rpc(env, 'cms_api_summary', { p_insurer: url.searchParams.get('insurer') || null }));
      }

      if (path === '/api/cases' && request.method === 'GET') {
        const tab = url.searchParams.get('tab') || 'open';
        return json(await rpc(env, 'cms_api_cases', {
          p_insurer: url.searchParams.get('insurer') || null,
          p_tab: TABS.has(tab) ? tab : 'open',
          p_q: (url.searchParams.get('q') || '').slice(0, 100) || null,
          p_limit: Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50)),
          p_offset: Math.max(0, Number(url.searchParams.get('offset')) || 0),
        }));
      }

      let m = path.match(/^\/api\/cases\/([^/]+)$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        const data = await rpc(env, 'cms_api_case', { p_case: m[1] });
        if (!data || !data.case) return json({ error: 'not_found' }, 404);
        return json(data);
      }

      m = path.match(/^\/api\/cases\/([^/]+)\/(brief|steps|knowledge)$/);
      if (m) {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        if (m[2] === 'knowledge' && request.method === 'GET') return json(await rpc(env, 'cms_api_knowledge', { p_case: m[1] }));
        if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
        const body = await request.json().catch(() => ({}));
        if (m[2] === 'brief') return json(await rpc(env, 'cms_api_request_brief', { p_case: m[1], p_actor: actor }));
        if (m[2] === 'steps') {
          return json(await rpc(env, 'cms_api_resolve_step', {
            p_case: m[1], p_key: String(body.key || '').slice(0, 120), p_text: String(body.text || '').slice(0, 500),
            p_resolution: body.resolution === 'not_required' ? 'not_required' : 'resolved', p_actor: actor,
          }));
        }
        return json(await rpc(env, 'cms_api_knowledge_add', {
          p_scope: ['general', 'client', 'case'].includes(body.scope) ? body.scope : 'case',
          p_case: m[1], p_body: String(body.body || '').slice(0, 2000), p_actor: actor, p_role: session.role,
        }));
      }

      m = path.match(/^\/api\/knowledge\/([^/]+)\/review$/);
      if (m && request.method === 'POST') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        const body = await request.json().catch(() => ({}));
        return json(await rpc(env, 'cms_api_knowledge_review', {
          p_id: m[1], p_decision: body.decision === 'retire' ? 'retire' : 'approve', p_actor: actor, p_role: session.role,
        }));
      }

      m = path.match(/^\/api\/cases\/([^/]+)\/link$/);
      if (m && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const ticket = Number(body.ticket_id);
        if (!UUID.test(m[1]) || !Number.isSafeInteger(ticket) || ticket <= 0) return json({ error: 'bad_request' }, 400);
        return json(await rpc(env, 'cms_api_link', { p_case: m[1], p_ticket: ticket, p_actor: actor }));
      }

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/(unlink|handled)$/);
      if (m && request.method === 'POST') {
        const fn = m[2] === 'unlink' ? 'cms_api_unlink' : 'cms_api_mark_handled';
        return json(await rpc(env, fn, { p_ticket: Number(m[1]), p_actor: actor }));
      }

      return json({ error: 'not_found' }, 404);
    } catch (err) {
      console.log('request failed', path, err && err.message);
      return json({ error: 'server_error' }, 500);
    }
  },
};
