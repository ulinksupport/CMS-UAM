// Myanmar CMS API. Sits between the dashboard and MyanmarDB.
// It checks the agent's login, then calls the cms_api_* database functions with the service key.
// Freshdesk: files are opened with read-only calls. Replies, status changes and test-ticket deletes go through
// fdWrite() below, which is off unless the database setting write_settings allows the ticket, and logs every attempt.

import { verifyPassword, signSession, readSession, parseCookies, pickMailbox } from './lib.js';

const COOKIE = 'cms_session';
// Raised with every update, and returned by /api/me, so anyone can see which version is actually live.
const BUILD = 44;
const SESSION_HOURS = 12;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const TABS = new Set(['all', 'act', 'turn', 'close', 'stale', 'open', 'needs_reply', 'complaints', 'unlinked', 'overdue', 'closed']);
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

const OPENAI = 'https://api.openai.com/v1/chat/completions';

function openai(env, payload) {
  return fetch(OPENAI, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// Added to the brief instructions, so a brief written by Refresh has the same timeline as the automatic ones: every email cited, stages marked.
const TIMELINE_RULES = [
  '',
  'EVERY-EMAIL RULE (overrides any earlier instruction to leave emails out of the chronology):',
  '- Every event whose kind starts with "email" must be cited in the chronology, including approvals, acknowledgements, reminders, chasers and resends.',
  '- A chronology line may cite several event ids in its source field, separated by commas, only when the emails are true repeats (the same sender saying the same thing). Say in the text that it was sent more than once.',
  '- Emails that say different things get their own lines. Never invent an id.',
  '',
  'STAGES: on the chronology line where a new claim stage starts, add "stage" with one of: documents, assessment, approved, rejected, payment, paid, complaint, closed. Leave it out on every other line.',
].join('\n');

// Writes the AI brief for one case straight away. The warmer workflow still picks the case up if this fails.
async function writeBrief(env, caseId) {
  const job = await rpc(env, 'cms_ai_job', { p_case: caseId });
  if (!job || !job.messages) return;
  const model = job.model || 'gpt-4.1-mini';
  // gpt-4 models take a temperature; the gpt-6 models take a reasoning effort instead. Both get an output cap.
  const extra = /^gpt-4/.test(model) ? { temperature: 0.2, max_tokens: 8000 } : { reasoning_effort: 'low', max_completion_tokens: 8000 };
  const messages = job.messages.map((x) => (x.role === 'system' ? { ...x, content: `${x.content}\n${TIMELINE_RULES}` } : x));
  const res = await openai(env, Object.assign({ model, response_format: { type: 'json_object' }, messages }, extra));
  if (!res.ok) { console.log('brief failed', res.status); return; }
  const data = await res.json();
  const content = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : null;
  await rpc(env, 'cms_ai_save', {
    p_case: caseId, p_fingerprint: job.fingerprint, p_content: content, p_model: data.model || job.model || null,
    p_in: data.usage ? data.usage.prompt_tokens : null, p_out: data.usage ? data.usage.completion_tokens : null,
  });
}

// Finds a file in Freshdesk and returns its short-lived download address. Read-only: two GET calls at most per page of conversations.
async function fileLink(env, where) {
  const base = `https://${env.FRESHDESK_DOMAIN || 'ulinkclaimsteam'}.freshdesk.com/api/v2`;
  const headers = { authorization: 'Basic ' + btoa(`${env.FRESHDESK_API_KEY}:X`) };
  const pick = (list) => {
    const all = list || [];
    return all.find((a) => a.name === where.name && (where.size == null || a.size === where.size)) || all.find((a) => a.name === where.name) || null;
  };
  let found = null;
  let seen = 0;
  if (String(where.source_id).startsWith('ticket:')) {
    const res = await fetch(`${base}/tickets/${where.ticket_id}`, { headers });
    if (!res.ok) return { problem: res.status };
    const list = (await res.json()).attachments || [];
    seen = list.length;
    found = pick(list);
  } else {
    const conv = String(where.source_id).replace('conv:', '');
    for (let page = 1; page <= 5 && !found; page++) {
      const res = await fetch(`${base}/tickets/${where.ticket_id}/conversations?per_page=100&page=${page}`, { headers });
      if (!res.ok) return { problem: res.status };
      const list = await res.json();
      const hit = list.find((c) => String(c.id) === conv);
      if (hit) { seen = (hit.attachments || []).length; found = pick(hit.attachments) || (hit.attachments || [])[where.index] || null; break; }
      if (list.length < 100) break;
    }
  }
  const url = found && found.attachment_url;
  if (!url || !/^https:\/\//.test(url)) return { problem: seen ? 'no_match' : 'not_found' };
  return { url, size: typeof found.size === 'number' ? found.size : null, name: String(found.name || ''), type: String(found.content_type || '') };
}

// Some files are already broken inside Freshdesk: received with nothing in them, or a PDF cut off before its end.
// Opening those gave a bare browser error. This looks at what Freshdesk holds (the size, and for a PDF its last
// two kilobytes) and returns a reason in plain words, or null when the file looks whole. One small read at most.
// Whether a PDF is whole is decided once and kept in the database (cms_file_checks). An n8n workflow reads the end of
// every PDF, because from here Freshdesk's file host often cannot be asked for part of a file: once it holds a compressed
// copy it returns the whole file whatever is asked, and Cloudflare always tells it compression is accepted.
// This live check is the fallback for a file the workflow has not reached yet; when it can judge, the answer is kept too.
async function fileTrouble(link, seen = {}) {
  if (link.size === 0) return 'empty';
  if (link.verdict === 'cut_off' || link.verdict === 'ok') { seen.stored = link.verdict; return link.verdict === 'ok' ? null : 'cut_off'; }
  const isPdf = /\.pdf$/i.test(link.name) || /pdf/i.test(link.type);
  if (!isPdf || !link.size || link.size < 1024) return null;
  try {
    const res = await fetch(link.url, { headers: { range: 'bytes=-4096', 'accept-encoding': 'identity' } });
    const total = Number(String(res.headers.get('content-range') || '').split('/')[1]);
    Object.assign(seen, { status: res.status, encoding: res.headers.get('content-encoding') || null, total: total || null, size: link.size, cache: res.headers.get('x-cache') || null });
    // The check only counts when the slice is plain and the total matches the size Freshdesk reports.
    if (res.status !== 206 || res.headers.get('content-encoding') || total !== link.size) { if (res.body) await res.body.cancel(); return null; }
    const tail = new TextDecoder('latin1').decode(await res.arrayBuffer());
    seen.judged = true;
    return tail.includes('%%EOF') ? null : 'cut_off';
  } catch (e) { seen.error = String((e && e.message) || e).slice(0, 120); return null; }
}
const fileSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
function filePage(title, lines, link) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const body = lines.map((l) => `<p>${esc(l)}</p>`).join('') + (link ? `<p><a href="${esc(link.url)}" rel="noreferrer">${esc(link.label)}</a></p>` : '');
  // Plain HTML on purpose: the site's security header blocks inline styles, and this must read well without any.
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ulink Myanmar CMS</title><h1>${esc(title)}</h1>${body}`,
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

// ---------- writing to Freshdesk (reply, status, test-ticket delete) ----------
const EMAIL = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function fd(env, path, init = {}) {
  const res = await fetch(`https://${env.FRESHDESK_DOMAIN || 'ulinkclaimsteam'}.freshdesk.com/api/v2${path}`, {
    ...init,
    headers: { authorization: 'Basic ' + btoa(`${env.FRESHDESK_API_KEY}:X`), ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { ok: res.ok, status: res.status, body };
}
// Freshdesk's refusal in plain words, with the fields it names (for example a field that must be filled before closing).
const fdProblem = (r) => {
  const b = r.body || {};
  const fields = Array.isArray(b.errors) ? b.errors.slice(0, 8).map((e) => `${e.field || 'field'}: ${String(e.message || e.code || '').slice(0, 80)}`).join('; ') : '';
  return `Freshdesk answered ${r.status}` + (b.description || b.message ? `: ${String(b.description || b.message).slice(0, 200)}` : '') + (fields ? ` (${fields})` : '');
};
// The closing fields Freshdesk named as empty or wrong when it refused a change, by the names the team knows.
const CLOSING_NAMES = { cf_policy_number: 'Policy Number', cf_no_of_documents: 'No. of Documents', cf_claim_submitted_date: 'Claim Submitted Date', cf_console_barcode: 'Console Barcode', cf_dental_or_vision: 'Dental or Vision',
  cf_case_uploaded_by: 'Case Uploaded By', cf_member_name: 'Member Name', cf_claimant_name: 'Claimant Name', cf_company_name: 'Company Name', cf_log_amount: 'LOG Amount', cf_claim_amount: 'Claim Amount', cf_claim_number: 'Claim Number', cf_treatment_date: 'Treatment Date', cf_transfer_date: 'Transfer Date' };
const fdMissing = (r) => {
  const errors = r && r.body && Array.isArray(r.body.errors) ? r.body.errors : [];
  const seen = [];
  for (const e of errors) { const n = CLOSING_NAMES[String(e.field || '').replace(/^custom_fields\./, '')]; if (n && !seen.includes(n)) seen.push(n); }
  return seen;
};
const html = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?/g, '\n').split('\n').map((l) => `<div>${l || '<br>'}</div>`).join('');

// Who may write to this ticket.
async function fdGate(env, ticket, session) {
  if (!env.FRESHDESK_API_KEY) return { stop: json({ ok: false, error: 'Sending from the CMS is not switched on yet.' }) };
  const check = await rpc(env, 'cms_api_write_check_v2', { p_ticket: ticket, p_actor: session.email, p_role: session.role || '' });
  if (!check || !check.allowed) return { stop: json({ ok: false, allowed: false, error: 'Sending from the CMS is not switched on for this ticket.' }) };
  return { check };
}
const lower = (s) => String(s || '').trim().toLowerCase();
const addrOf = (s) => { const m = String(s || '').match(/<([^>]+)>/); return lower(m ? m[1] : s); };
// The list of Freshdesk mailboxes changes a few times a year, so one copy is kept for five minutes.
let mailboxCache = null;
async function fdMailboxes(env) {
  if (mailboxCache && Date.now() - mailboxCache.at < 300000) return mailboxCache.res;
  const res = await fd(env, '/email_configs?per_page=100');
  if (res.ok && Array.isArray(res.body)) mailboxCache = { at: Date.now(), res };
  return res;
}
// Which fields Freshdesk wants filled in before a ticket can close, and the choices its lists allow. Set by the team in Freshdesk, so it is read from there.
let formCache = null;
async function fdForm(env) {
  if (formCache && Date.now() - formCache.at < 900000) return formCache.form;
  const res = await fd(env, '/ticket_fields');
  if (!res.ok || !Array.isArray(res.body)) return { required: [], choices: {}, labels: {} };
  const form = { required: [], choices: {}, labels: {} };
  for (const f of res.body) {
    const key = String((f && f.name) || '');
    if (!key.startsWith('cf_')) continue;
    form.labels[key] = String(f.label || key);
    if (f.required_for_closure) form.required.push(key);
    const c = Array.isArray(f.choices) ? f.choices : f.choices && typeof f.choices === 'object' ? Object.keys(f.choices) : [];
    const names = c.map((x) => (typeof x === 'string' ? x : x && typeof x.value === 'string' ? x.value : null)).filter(Boolean);
    if (names.length) form.choices[key] = names;
  }
  formCache = { at: Date.now(), form };
  return form;
}
async function fdTicket(env, ticket, check) {
  const [t, cfg, first] = await Promise.all([
    fd(env, `/tickets/${ticket}?include=requester`),
    fdMailboxes(env),
    fd(env, `/tickets/${ticket}/conversations?per_page=100`),
  ]);
  if (!t.ok || !t.body) return { error: t.status === 404 ? 'Freshdesk has no ticket with that number.' : fdProblem(t) };
  if (!cfg.ok) return { error: 'Freshdesk did not answer just now, so nothing was sent. Try again in a minute.' };
  const boxes = new Map();
  (Array.isArray(cfg.body) ? cfg.body : []).forEach((c) => {
    if (c && c.active !== false && EMAIL.test(c.reply_email || '')) boxes.set(lower(c.reply_email), { id: c.id, email: c.reply_email, name: c.name && c.name !== c.reply_email ? c.name : null });
  });
  const ticketBox = [...boxes.values()].find((b) => b.id === t.body.email_config_id) || null;
  let earlier = null;
  let page = Array.isArray(first.body) ? first.body : [];
  for (let n = 2; ; n += 1) {
    page.forEach((c) => { if (c && c.incoming === false && c.private === false && c.from_email) earlier = addrOf(c.from_email); });
    if (page.length < 100 || n > 4) break;
    const more = await fd(env, `/tickets/${ticket}/conversations?per_page=100&page=${n}`);
    page = Array.isArray(more.body) ? more.body : [];
  }
  const rule = check && check.mailbox_rule && typeof check.mailbox_rule === 'object' ? check.mailbox_rule : null;
  const box = pickMailbox({ rule, boxes, ticketBox, earlier, type: t.body.type || (check && check.ticket_type) || null });
  const to = (t.body.requester && t.body.requester.email) || null;
  return { ticket: t.body, from: box ? box.email : null, fromName: box ? box.name : null, fromWhy: box ? box.why : null, rule, to, cc: (t.body.cc_emails || []).filter((e) => EMAIL.test(e)) };
}
const NO_MAILBOX = 'The CMS could not work out which address this reply should come from, so nothing was sent. Send this one from Freshdesk and tell IT the ticket number.';
const fdLog = (env, ticket, actor, action, detail, ok, error) =>
  rpc(env, 'cms_api_write_log', { p_ticket: ticket, p_actor: actor, p_action: action, p_detail: detail, p_ok: ok, p_error: error || null }).catch(() => null);

// The standard footer the team's Freshdesk replies carry for this mailbox (set in the database), or nothing.
// It follows the insurer when the insurer has a rule (AYA SOMPO replies carry the same notice from either of its addresses).
const footerFor = (check, from, rule) => {
  if (rule && typeof rule.footer === 'string') return rule.footer.trim();
  const f = check && check.footers && from ? check.footers[String(from).toLowerCase()] : null;
  return typeof f === 'string' && f.trim() ? f.trim() : '';
};
// One blank line at most between paragraphs, whatever was typed or pasted.
const tidyReply = (t) => String(t).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// The team ends every reply with "Thank you and Best Regards," and their own name. Added unless the reply already ends that way.
const SIGNED = /(regards|sincerely|thank you|thanks)[ ,.!]*(\n[^\n]{0,60}){0,2}$/i;
const signOffFor = (text, name) => (SIGNED.test(tidyReply(text)) ? '' : `Thank you and Best Regards,\n${String(name || '').trim()}`.trim());
const withFooter = (text, signOff, footer) => html(tidyReply(text) + (signOff ? `\n\n${signOff}` : '')) + (footer ? `<div><br></div><div style="font-size:12px;color:#666">${html(footer)}</div>` : '');

async function fdCompose(env, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (gate.check.no_reply_reason) return json({ ok: false, allowed: true, no_reply: true, error: gate.check.no_reply_reason, status: gate.check.status_code, statuses: gate.check.statuses || [], closed_status: gate.check.closed_status });
  const info = await fdTicket(env, ticket, gate.check);
  if (info.error) return json({ ok: false, error: info.error });
  return json({ ok: true, allowed: true, test: gate.check.test, to: info.to, cc: info.cc, from: info.from, from_name: info.fromName, from_why: info.fromWhy,
    ticket_type: info.ticket.type || null, footer: footerFor(gate.check, info.from, info.rule), sign_off: `Thank you and Best Regards,\n${session.name || ''}`.trim(),
    subject: info.ticket.subject, status: info.ticket.status, statuses: gate.check.statuses || [], closed_status: gate.check.closed_status });
}

async function fdSetStatus(env, ticket, status, session, check) {
  const known = (check.statuses || []).some((x) => Number(x.code) === status) || status === Number(check.closed_status);
  if (!Number.isInteger(status) || !known) return { ok: false, error: 'That status is not one this insurer uses.' };
  const r = await fd(env, `/tickets/${ticket}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }) });
  await fdLog(env, ticket, session.email, 'status', { status, from_status: check.status_code }, r.ok, r.ok ? null : fdProblem(r));
  if (r.ok) return { ok: true, status };
  const missing = fdMissing(r);
  if (missing.length) return { ok: false, missing, can_fill: !!check.fields, error: 'Freshdesk will not close this ticket until these are filled in: ' + missing.join(', ') + '.' };
  return { ok: false, error: fdProblem(r) };
}

// An internal note on a ticket. Private: the member never sees it and no email is sent.
// The team signs its notes with the writer's name, so the CMS adds it.
async function fdNote(env, request, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (!gate.check.notes) return json({ ok: false, error: 'Adding notes from the CMS is not switched on yet.' });
  const b = await request.json().catch(() => ({}));
  const text = tidyReply(String(b.body || ''));
  if (text.length < 2 || text.length > 5000) return json({ ok: false, error: 'Write the note first (up to 5,000 characters).' }, 400);
  let agentId = null;
  if (gate.check.reply_agent_email) {
    const a = await fd(env, `/agents?email=${encodeURIComponent(gate.check.reply_agent_email)}`);
    if (a.ok && Array.isArray(a.body) && a.body[0] && a.body[0].id) agentId = a.body[0].id;
  }
  const payload = { body: html(text + `\n\nby ${String(session.name || session.email).trim()} (from the CMS)`), private: true };
  if (agentId) payload.user_id = agentId;
  const r = await fd(env, `/tickets/${ticket}/notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  await fdLog(env, ticket, session.email, 'note', { length: text.length, note_id: r.ok && r.body ? r.body.id : null }, r.ok, r.ok ? null : fdProblem(r));
  return json(r.ok ? { ok: true } : { ok: false, error: fdProblem(r) });
}

// The five fields Freshdesk requires before a ticket can be closed. Nothing else on a ticket can be changed from here.
const CLOSING_FIELDS = {
  cf_policy_number: (v) => (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 60 ? v.trim() : undefined),
  cf_console_barcode: (v) => (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 60 ? v.trim() : undefined),
  cf_no_of_documents: (v) => (/^\d{1,3}$/.test(String(v).trim()) ? Number(String(v).trim()) : undefined),
  cf_claim_submitted_date: (v) => { const t = String(v || '').trim(); if (!/^20\d\d-\d\d-\d\d$/.test(t)) return undefined; const d = new Date(t + 'T00:00:00Z'); return !isNaN(d) && d.toISOString().slice(0, 10) === t && d.getTime() <= Date.now() + 86400000 ? t : undefined; },
  cf_dental_or_vision: (v) => (['Dental Claim', 'Vision Claim', 'None'].includes(v) ? v : undefined),
};
async function fdFields(env, request, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (!gate.check.fields) return json({ ok: false, error: 'Filling in ticket fields from the CMS is not switched on yet.' });
  const b = await request.json().catch(() => ({}));
  const given = b && typeof b.fields === 'object' && b.fields ? b.fields : {};
  const clean = {};
  for (const key of Object.keys(given)) {
    if (!CLOSING_FIELDS[key]) return json({ ok: false, error: 'That field cannot be changed from the CMS.' }, 400);
    const v = CLOSING_FIELDS[key](given[key]);
    if (v === undefined) return json({ ok: false, error: 'One of the values is not in the form Freshdesk accepts. Check the date and the number.' }, 400);
    clean[key] = v;
  }
  if (!Object.keys(clean).length) return json({ ok: false, error: 'Nothing to save.' }, 400);
  const r = await fd(env, `/tickets/${ticket}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ custom_fields: clean }) });
  await fdLog(env, ticket, session.email, 'fields', { fields: Object.keys(clean) }, r.ok, r.ok ? null : fdProblem(r));
  return json(r.ok ? { ok: true } : { ok: false, error: fdProblem(r) });
}

// A new ticket. Off since 24 Dec 2026 and no longer in the dashboard: refused for everyone while write_settings.create_enabled is false.
// The insurer and type must be ones the CMS already knows; everything typed is length-checked and escaped.
const PHONE = /^\+?[0-9][0-9 ()-]{5,19}$/;
const oneLine = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
async function fdCreate(env, request, session) {
  if (!env.FRESHDESK_API_KEY) return json({ ok: false, error: 'Sending from the CMS is not switched on yet.' });
  const b = await request.json().catch(() => ({}));
  const email = oneLine(b.email, 200).toLowerCase(), phone = oneLine(b.phone, 20), name = oneLine(b.name, 80);
  const subject = oneLine(b.subject, 200), details = tidyReply(String(b.details || '')).slice(0, 5000);
  const policy = oneLine(b.policy, 60), claim = oneLine(b.claim, 60), caseId = b.case_id ? String(b.case_id) : null;
  if (email && !EMAIL.test(email)) return json({ ok: false, error: 'The email address does not look right.' }, 400);
  if (phone && !PHONE.test(phone)) return json({ ok: false, error: 'The phone number should have digits only, with or without a + in front.' }, 400);
  if (!email && !phone) return json({ ok: false, error: 'Give the member\'s email address or phone number, so Freshdesk knows who the ticket is for.' }, 400);
  if (name.length < 2) return json({ ok: false, error: 'Give the member\'s name.' }, 400);
  if (subject.length < 3 || details.length < 3) return json({ ok: false, error: 'Give a subject and say what the ticket is about.' }, 400);
  if (caseId && !UUID.test(caseId)) return json({ error: 'bad_request' }, 400);
  const check = await rpc(env, 'cms_api_create_check', { p_actor: session.email, p_role: session.role || '', p_email: email });
  if (!check || !check.enabled || !check.allowed) return json({ ok: false, error: 'Creating tickets from the CMS is not switched on yet.' });
  const insurer = (check.insurers || []).find((i) => i.key === b.insurer);
  if (!insurer || !insurer.group_id) return json({ ok: false, error: 'Choose the insurer.' }, 400);
  if (!(insurer.types || []).includes(b.type)) return json({ ok: false, error: 'Choose the ticket type.' }, 400);
  const custom = { cf_member_name: name };
  if (policy) custom.cf_policy_number = policy;
  if (claim) custom.cf_claim_number = claim;
  const payload = {
    name, subject, type: b.type, status: 2, priority: 1, source: 3, group_id: insurer.group_id, custom_fields: custom,
    description: html(details) + `<div><br></div><div style="font-size:12px;color:#666">Created in the CMS by ${html(session.name || session.email).replace(/<\/?div>/g, '')}</div>`,
  };
  if (email) payload.email = email; else payload.phone = phone;
  if (email && phone) payload.phone = phone;
  const r = await fd(env, '/tickets', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const id = r.ok && r.body ? r.body.id : null;
  await fdLog(env, id || 0, session.email, 'create', { insurer: insurer.key, type: b.type, case_id: caseId, test: !!check.test }, !!id, id ? null : fdProblem(r));
  if (!id) return json({ ok: false, error: fdProblem(r) });
  if (check.test) await rpc(env, 'cms_api_write_test', { p_action: 'add', p_ticket: id });
  let linked = false;
  if (caseId) { const l = await rpc(env, 'cms_api_ticket_created', { p_ticket: id, p_case: caseId, p_actor: session.email }).catch(() => null); linked = !!(l && l.linked); }
  return json({ ok: true, ticket: id, linked, test: !!check.test });
}

// ---------- updating a ticket: status, priority, type, tags and fields in one change ----------
// The closing fields, plus the claim details the team fills in while a claim is worked on.
const pastDate = CLOSING_FIELDS.cf_claim_submitted_date;
const textUpTo = (v, max) => { const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''; return t && t.length <= max ? t : undefined; };
const TICKET_FIELDS = {
  ...CLOSING_FIELDS,
  cf_claim_number: CLOSING_FIELDS.cf_policy_number,
  cf_treatment_date: (v) => { const t = String(v || '').trim(); return /^20\d\d-\d\d-\d\d$/.test(t) && !isNaN(new Date(t + 'T00:00:00Z')) && new Date(t + 'T00:00:00Z').toISOString().slice(0, 10) === t ? t : undefined; },
  cf_transfer_date: pastDate,
  cf_case_uploaded_by: (v) => textUpTo(v, 100), cf_member_name: (v) => textUpTo(v, 100), cf_claimant_name: (v) => textUpTo(v, 100), cf_company_name: (v) => textUpTo(v, 200), cf_log_amount: (v) => textUpTo(v, 40),
  cf_claim_amount: (v) => { const t = String(v).replace(/,/g, '').trim(); return /^\d{1,10}(\.\d{1,2})?$/.test(t) ? Number(t) : undefined; },
};
const PRIORITIES = { 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Urgent' };
const okTag = (t) => typeof t === 'string' && t.trim().length >= 2 && t.trim().length <= 32 && !/[,;<>"\n\r\t]/.test(t);
const tagKey = (t) => t.trim().toLowerCase();

// What the ticket holds in Freshdesk at this moment, and what may be chosen.
async function fdEdit(env, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (!gate.check.updates) return json({ ok: false, error: 'Updating tickets from the CMS is not switched on yet.' });
  const [t, opt, form] = await Promise.all([fd(env, `/tickets/${ticket}`), rpc(env, 'cms_api_ticket_options', { p_ticket: ticket }).catch(() => null), fdForm(env)]);
  if (!t.ok || !t.body) return json({ ok: false, error: t.status === 404 ? 'Freshdesk has no ticket with that number.' : fdProblem(t) });
  const cf = t.body.custom_fields || {}, fields = {};
  if (gate.check.fields) for (const k of Object.keys(TICKET_FIELDS)) fields[k] = cf[k] == null ? '' : cf[k];
  return json({ ok: true, status: t.body.status, priority: t.body.priority, type: t.body.type || null, tags: t.body.tags || [], fields,
    statuses: gate.check.statuses || [], closed_status: gate.check.closed_status, types: gate.check.type_change ? gate.check.types || [] : [], known_tags: (opt && opt.tags) || [],
    required: form.required.filter((k) => Object.hasOwn(TICKET_FIELDS, k)), choices: Object.fromEntries(Object.keys(TICKET_FIELDS).filter((k) => form.choices[k]).map((k) => [k, form.choices[k]])),
    // Needed for closing but not on the CMS form: only their names, so the person knows to use Freshdesk.
    required_elsewhere: form.required.filter((k) => !Object.hasOwn(TICKET_FIELDS, k) && (cf[k] == null || cf[k] === '')).map((k) => form.labels[k]) });
}

async function fdUpdate(env, request, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  const c = gate.check;
  if (!c.updates) return json({ ok: false, error: 'Updating tickets from the CMS is not switched on yet.' });
  const b = await request.json().catch(() => ({}));
  const bad = (error) => json({ ok: false, error }, 400);
  const put = {}, changes = {};
  if (b.status != null) {
    const s = (c.statuses || []).find((x) => Number(x.code) === Number(b.status));
    if (!s) return bad('That status is not one this insurer uses.');
    put.status = Number(s.code); changes.status = s.label;
  }
  if (b.priority != null) {
    if (!PRIORITIES[b.priority]) return bad('Choose one of the listed priorities.');
    put.priority = Number(b.priority); changes.priority = PRIORITIES[b.priority];
  }
  if (b.type != null) {
    if (!c.type_change) return bad('Changing the ticket type from the CMS is not switched on for this ticket.');
    if (!(c.types || []).includes(b.type)) return bad('Choose one of the listed types.');
    put.type = b.type; changes.type = b.type;
  }
  if (b.fields != null) {
    if (!c.fields) return bad('Filling in ticket fields from the CMS is not switched on yet.');
    const custom = {};
    for (const key of Object.keys(Object(b.fields))) {
      if (!Object.hasOwn(TICKET_FIELDS, key)) return bad('That field cannot be changed from the CMS.');
      const v = TICKET_FIELDS[key](b.fields[key]);
      if (v === undefined) return bad('One of the values is not in the form Freshdesk accepts. Check the dates and the numbers.');
      custom[key] = v;
    }
    // Only the names of the fields are logged, never what was typed.
    if (Object.keys(custom).length) { put.custom_fields = custom; changes.fields = Object.keys(custom); }
  }
  const list = (v) => (Array.isArray(v) ? v : []);
  const plus = list(b.add_tags), minus = list(b.remove_tags);
  if (plus.length > 10 || minus.length > 20 || !plus.every(okTag) || !minus.every((t) => typeof t === 'string')) return bad('A tag is 2 to 32 characters, without commas or quotation marks.');
  if (plus.length || minus.length) {
    // Freshdesk replaces the whole list of tags, so start from the list as it is right now and keep every tag nobody asked to change.
    const now = await fd(env, `/tickets/${ticket}`);
    if (!now.ok || !now.body || !Array.isArray(now.body.tags)) return json({ ok: false, error: 'Freshdesk did not answer just now, so nothing was changed. Try again in a minute.' });
    const drop = new Set(minus.map(tagKey)), have = new Set(now.body.tags.map(tagKey));
    const added = [];
    for (const t of plus) if (!have.has(tagKey(t))) { have.add(tagKey(t)); added.push(t.trim()); }
    const removed = now.body.tags.filter((t) => drop.has(tagKey(t)));
    if (added.length || removed.length) {
      put.tags = now.body.tags.filter((t) => !drop.has(tagKey(t))).concat(added.filter((t) => !drop.has(tagKey(t))));
      if (added.length) changes.tags_added = added;
      if (removed.length) changes.tags_removed = removed;
    }
  }
  if (!Object.keys(put).length) return bad('Nothing to change.');
  const r = await fd(env, `/tickets/${ticket}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(put) });
  await fdLog(env, ticket, session.email, 'update', { changes }, r.ok, r.ok ? null : fdProblem(r));
  if (r.ok) return json({ ok: true, changes, tags: put.tags || null });
  const missing = fdMissing(r);
  if (missing.length) return json({ ok: false, missing, error: 'Freshdesk saved nothing yet. It needs these filled in first: ' + missing.join(', ') + '.' });
  return json({ ok: false, error: fdProblem(r) });
}

async function fdType(env, request, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (!gate.check.type_change) return json({ ok: false, error: 'Changing the ticket type from the CMS is not switched on for this ticket.' });
  const b = await request.json().catch(() => ({}));
  if (!(gate.check.types || []).includes(b.type)) return json({ ok: false, error: 'Choose one of the listed types.' }, 400);
  if (b.type === gate.check.ticket_type) return json({ ok: false, error: 'The ticket already has that type.' }, 400);
  const r = await fd(env, `/tickets/${ticket}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: b.type }) });
  await fdLog(env, ticket, session.email, 'type', { from: gate.check.ticket_type || null, to: b.type }, r.ok, r.ok ? null : fdProblem(r));
  return json(r.ok ? { ok: true, type: b.type } : { ok: false, error: fdProblem(r) });
}

// Off since 24 Dec 2026: the CMS drafts replies and the team sends them from Freshdesk. The switch is write_settings.reply_enabled.
async function fdReply(env, request, ticket, session) {
  const gate = await fdGate(env, ticket, session);
  if (gate.stop) return gate.stop;
  if (gate.check.reply_enabled !== true) return json({ ok: false, error: 'Emails are not sent from the CMS. Copy the draft and send it from Freshdesk.' }, 403);
  let text = '';
  let cc = [];
  let status = null;
  let files = [];
  if ((request.headers.get('content-type') || '').includes('multipart/form-data')) {
    const form = await request.formData();
    text = String(form.get('body') || '');
    cc = String(form.get('cc') || '').split(/[,;\s]+/).filter(Boolean);
    status = form.get('status') ? Number(form.get('status')) : null;
    files = form.getAll('files').filter((f) => f && typeof f === 'object' && 'size' in f && f.size > 0);
  } else {
    const b = await request.json().catch(() => ({}));
    text = String(b.body || '');
    cc = Array.isArray(b.cc) ? b.cc.map(String) : String(b.cc || '').split(/[,;\s]+/).filter(Boolean);
    status = b.status == null || b.status === '' ? null : Number(b.status);
  }
  text = text.trim();
  if (text.length < 2 || text.length > 20000) return json({ ok: false, error: 'Write the reply first (up to 20,000 characters).' }, 400);
  if (cc.length > 10 || cc.some((e) => !EMAIL.test(e))) return json({ ok: false, error: 'One of the CC addresses is not a valid email address.' }, 400);
  if (files.length > MAX_FILES || files.reduce((n, f) => n + f.size, 0) > MAX_FILE_BYTES) return json({ ok: false, error: 'Attach at most 5 files and 10 MB in total.' }, 400);

  if (gate.check.no_reply_reason) return json({ ok: false, error: gate.check.no_reply_reason });
  const info = await fdTicket(env, ticket, gate.check);
  if (info.error) return json({ ok: false, error: info.error });
  if (!info.to) return json({ ok: false, error: 'This ticket has no requester email address in Freshdesk, so there is nobody to send to.' });
  if (!info.from) return json({ ok: false, error: NO_MAILBOX });

  let agentId = null;
  if (gate.check.reply_agent_email) {
    const a = await fd(env, `/agents?email=${encodeURIComponent(gate.check.reply_agent_email)}`);
    if (a.ok && Array.isArray(a.body) && a.body[0] && a.body[0].id) agentId = a.body[0].id;
  }
  let init;
  if (files.length) {
    const out = new FormData();
    out.append('body', withFooter(text, signOffFor(text, session.name), footerFor(gate.check, info.from, info.rule)));
    out.append('from_email', info.from);
    if (agentId) out.append('user_id', String(agentId));
    cc.forEach((e) => out.append('cc_emails[]', e));
    files.forEach((f) => out.append('attachments[]', f, f.name || 'file'));
    init = { method: 'POST', body: out };
  } else {
    const payload = { body: withFooter(text, signOffFor(text, session.name), footerFor(gate.check, info.from, info.rule)), from_email: info.from, cc_emails: cc };
    if (agentId) payload.user_id = agentId;
    init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
  }
  const r = await fd(env, `/tickets/${ticket}/reply`, init);
  const detail = { to: info.to, from: info.from, from_why: info.fromWhy, cc, chars: text.length, files: files.map((f) => ({ name: f.name, size: f.size })), as_agent: agentId,
    conversation_id: r.body && r.body.id, sent_from: r.body && r.body.from_email, sent_to: r.body && (r.body.to_emails || r.body.replied_to) };
  await fdLog(env, ticket, session.email, 'reply', detail, r.ok, r.ok ? null : fdProblem(r));
  if (!r.ok) return json({ ok: false, error: `The reply was NOT sent. ${fdProblem(r)}` });
  let statusResult = null;
  if (status != null) statusResult = await fdSetStatus(env, ticket, status, session, gate.check);
  return json({ ok: true, sent: { to: info.to, from: (r.body && r.body.from_email) || info.from, cc, files: files.length, conversation_id: r.body && r.body.id }, status: statusResult });
}

function page(text, status) {
  return new Response(`<!doctype html><meta charset="utf-8"><title>Ulink Myanmar CMS</title><p style="font:16px system-ui;margin:40px">${text}</p>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// Answers a question about one case. The answer is streamed as plain text so the first words show within a second or two.
async function chat(env, ctx, caseId, question, actor) {
  if (!env.OPENAI_API_KEY) return json({ ok: false, error: 'The AI chat is not switched on yet.' });
  const start = await rpc(env, 'cms_api_chat_start', { p_case: caseId, p_question: question, p_actor: actor });
  if (!start || start.ok === false) return json(start || { ok: false, error: 'Could not start the chat.' });
  const model = start.model || 'gpt-4.1-mini';
  // gpt-6 models refuse a temperature; reasoning is off there so the first words still come quickly.
  const extra = /^gpt-4/.test(model) ? { temperature: 0.2 } : { reasoning_effort: 'none' };
  const res = await openai(env, Object.assign({ model, stream: true, messages: start.messages }, extra));
  if (!res.ok || !res.body) {
    console.log('chat failed', res.status);
    return json({ ok: false, error: 'The assistant could not answer just now. Try again in a moment.' });
  }
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const pump = (async () => {
    let buf = '';
    let answer = '';
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let piece = null;
          try { const d = JSON.parse(data); piece = d.choices && d.choices[0] && d.choices[0].delta ? d.choices[0].delta.content : null; } catch { piece = null; }
          if (piece) { answer += piece; await writer.write(enc.encode(piece)); }
        }
      }
    } catch (err) {
      console.log('chat stream stopped', err && err.message);
    } finally {
      try { await writer.close(); } catch { /* the reader went away */ }
      if (answer) await rpc(env, 'cms_api_chat_save', { p_case: caseId, p_answer: answer, p_actor: actor }).catch(() => {});
    }
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(pump);
  return new Response(readable, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } });
}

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
  async fetch(request, env, ctx) {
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

      if (path === '/api/me' && request.method === 'GET') {
        // "sending" tells the dashboard whether to offer replying and status changes from the CMS.
        let sending = false;
        let notes = false; let fields = false; let creating = false; let typing = false; let updates = false;
        if (env.FRESHDESK_API_KEY) await rpc(env, 'cms_api_write_check_v2', { p_ticket: 0, p_actor: session.email, p_role: session.role || '' }).then((c) => { sending = !!(c && c.enabled); notes = sending && !!(c && c.notes); fields = sending && !!(c && c.fields); creating = sending && !!(c && c.creating); typing = sending && !!(c && c.type_change); updates = sending && !!(c && c.updates); }).catch(() => {});
        return json({ name: session.name, role: session.role, email: session.email, sending, notes, fields, creating, typing, updates, build: BUILD });
      }

      if (path === '/api/summary' && request.method === 'GET') {
        return json(await rpc(env, 'cms_api_summary', { p_insurer: url.searchParams.get('insurer') || null }));
      }

      if (path === '/api/sla' && request.method === 'GET') {
        const insurer = url.searchParams.get('insurer');
        return json(await rpc(env, 'cms_api_sla', { p_insurer: insurer && /^[a-z0-9_]{1,40}$/.test(insurer) ? insurer : null, p_days: [7, 30, 90].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30 }));
      }

      if ((path === '/api/sla/alerts' || path === '/api/sla/patterns') && request.method === 'GET') {
        const insurer = url.searchParams.get('insurer'), args = { p_insurer: insurer && /^[a-z0-9_]{1,40}$/.test(insurer) ? insurer : null };
        if (path === '/api/sla/alerts') return json(await rpc(env, 'cms_api_sla_alerts', args));
        return json(await rpc(env, 'cms_api_sla_patterns', { ...args, p_days: [7, 30, 90].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30 }));
      }
      if (path === '/api/sla/late' && request.method === 'GET') {
        // The overdue items behind one line of the patterns page.
        const q = url.searchParams, insurer = q.get('insurer'), rule = q.get('rule'), type = q.get('type');
        return json(await rpc(env, 'cms_api_sla_late', { p_insurer: insurer && /^[a-z0-9_]{1,40}$/.test(insurer) ? insurer : null, p_days: [7, 30, 90].includes(Number(q.get('days'))) ? Number(q.get('days')) : 30,
          p_rule: rule && /^[a-z0-9_]{1,40}$/.test(rule) ? rule : null, p_type: type && /^[A-Za-z ]{2,40}$/.test(type) ? type : null }));
      }
      const ackId = path.match(/^\/api\/sla\/alerts\/(\d{1,12})\/handled$/);
      if (ackId && request.method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await rpc(env, 'cms_api_sla_ack', { p_id: Number(ackId[1]), p_actor: actor, p_note: oneLine(b.note, 300) || null, p_undo: b.undo === true }));
      }

      if (path === '/api/cases' && request.method === 'GET') {
        const tab = url.searchParams.get('tab') || 'open';
        return json(await rpc(env, 'cms_api_cases', {
          p_insurer: url.searchParams.get('insurer') || null,
          p_tab: TABS.has(tab.split(':')[0]) ? tab.split(':')[0] + (tab.split(':')[1] === 'waiting' ? ':waiting' : '') : 'open',
          p_q: (url.searchParams.get('q') || '').slice(0, 100) || null,
          p_limit: Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50)),
          p_offset: Math.max(0, Number(url.searchParams.get('offset')) || 0),
        }));
      }

      let m = path.match(/^\/api\/cases\/([^/]+)$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        const data = await rpc(env, 'cms_api_case', { p_case: m[1] });
        if (!data || !data.case) {
          // The case may have been joined into another one: say where it went so old links still work.
          const moved = await rpc(env, 'cms_api_case_moved', { p_case: m[1] }).catch(() => null);
          return json({ error: 'not_found', moved_to: (moved && moved.moved_to) || null }, 404);
        }
        return json(data);
      }

      m = path.match(/^\/api\/cases\/([^/]+)\/sla$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        return json((await rpc(env, 'cms_api_sla_case', { p_case: m[1] })) || []);
      }

      // Every other case of the same member, newest first.
      m = path.match(/^\/api\/cases\/([^/]+)\/related$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        return json((await rpc(env, 'cms_api_member_cases', { p_case: m[1] })) || { total: 0, rows: [] });
      }

      m = path.match(/^\/api\/events\/([^/]+)$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        const ev = await rpc(env, 'cms_api_event', { p_id: m[1] });
        return ev ? json(ev) : json({ error: 'not_found' }, 404);
      }

      m = path.match(/^\/api\/events\/([^/]+)\/files\/(\d{1,3})$/);
      if (m && request.method === 'GET') {
        if (!UUID.test(m[1])) return page('That file link is not valid.', 400);
        if (!env.FRESHDESK_API_KEY) return page('Opening files is not switched on yet. Open the ticket in Freshdesk to see this file.', 503);
        const where = await rpc(env, 'cms_api_event_file', { p_id: m[1], p_index: Number(m[2]), p_actor: actor });
        if (!where || !where.ok) return page('That file is no longer listed on this message.', 404);
        const link = await fileLink(env, { ...where, index: Number(m[2]) });
        if (!link.problem) link.verdict = where.verdict || null;
        if (link.problem === 401 || link.problem === 403) return page('Freshdesk refused the saved API key (answer ' + link.problem + '). The key needs to be set again for file opening to work.', 502);
        if (link.problem === 429) return page('Freshdesk is busy right now. Try again in a minute.', 503);
        if (!link.url) return page('Freshdesk did not return this file (' + link.problem + '). It may have been removed. Open the ticket in Freshdesk to check.', 404);
        // For an admin, ?why=1 shows how the CMS judged this file (no file content, no link): used to check the checker.
        if (url.searchParams.get('why') === '1' && session.role === 'admin') {
          const seen = {}; const verdict = await fileTrouble(link, seen);
          return json({ build: BUILD, kind: /\.pdf$/i.test(link.name) || /pdf/i.test(link.type) ? 'pdf' : 'other', verdict: verdict || 'opens normally', seen });
        }
        const seenNow = {};
        const trouble = await fileTrouble(link, seenNow);
        if (seenNow.judged && ctx && ctx.waitUntil) ctx.waitUntil(rpc(env, 'cms_file_check_save', { p_rows: [{ event_id: m[1], idx: Number(m[2]), size: link.size, verdict: trouble === 'cut_off' ? 'cut_off' : 'ok', detail: '' }], p_by: 'cms' }).catch(() => {}));
        if (trouble === 'empty') return filePage('This file is empty in Freshdesk', [
          `Freshdesk reports "${link.name}" as 0 KB, and its file storage returns nothing for it. The CMS shows exactly what Freshdesk gives; there is no content to display.`,
          'If the file is needed, look for it in the mailbox the email came to, or ask the sender to send it again.']);
        // The site's own security header (set on Vercel) forbids showing another site inside a CMS page, so a file that
        // looks whole is handed straight to the browser, as before. Only a file the CMS can prove broken gets a page.
        if (trouble === 'cut_off') return filePage('This PDF is incomplete in Freshdesk', [
          `The copy of "${link.name}" that Freshdesk holds (${fileSize(link.size)}) stops before its end, so a browser cannot display it.`,
          'Ask the sender to send it again, in smaller parts if it is a large scan.'],
          { url: link.url, label: 'Download the file as Freshdesk has it' });
        return new Response(null, { status: 302, headers: { location: link.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      }

      m = path.match(/^\/api\/suggestions\/([^/]+)\/(accept|reject)$/);
      if (m && request.method === 'POST') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        return json(await rpc(env, 'cms_api_suggestion_decide', { p_id: m[1], p_decision: m[2], p_actor: actor }));
      }

      m = path.match(/^\/api\/cases\/([^/]+)\/chat$/);
      if (m && request.method === 'POST') {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        const body = await request.json().catch(() => ({}));
        return await chat(env, ctx, m[1], String(body.question || '').slice(0, 2000), actor);
      }

      m = path.match(/^\/api\/cases\/([^/]+)\/(brief|steps|knowledge)$/);
      if (m) {
        if (!UUID.test(m[1])) return json({ error: 'bad_request' }, 400);
        if (m[2] === 'knowledge' && request.method === 'GET') return json(await rpc(env, 'cms_api_knowledge', { p_case: m[1] }));
        if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
        const body = await request.json().catch(() => ({}));
        if (m[2] === 'brief') {
          const queued = await rpc(env, 'cms_api_request_brief', { p_case: m[1], p_actor: actor });
          if (queued && queued.ok && env.OPENAI_API_KEY && ctx && ctx.waitUntil) {
            ctx.waitUntil(writeBrief(env, m[1]).catch((err) => console.log('brief failed', err && err.message)));
            return json({ ok: true, mode: 'now' });
          }
          return json(queued);
        }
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

      if (path === '/api/due-to-close' && request.method === 'GET') return json(await rpc(env, 'cms_api_due_to_close', {}));
      if (path === '/api/writes' && request.method === 'GET') return json(await rpc(env, 'cms_api_writes', { p_limit: 150 }));

      if (path === '/api/fd/find' && request.method === 'GET') {
        // Finds tickets by the sender's address, for example a test email, without anyone opening Freshdesk.
        if (session.role !== 'admin') return json({ error: 'forbidden' }, 403);
        const email = (url.searchParams.get('email') || '').trim();
        if (!EMAIL.test(email)) return json({ error: 'bad_request' }, 400);
        if (!env.FRESHDESK_API_KEY) return json({ ok: false, error: 'The Freshdesk key is not set on the Worker.' });
        // Freshdesk only accepts the email filter for an address it already knows, so look the contact up first.
        const who = await fd(env, `/contacts?email=${encodeURIComponent(email)}`);
        if (!who.ok) return json({ ok: false, error: fdProblem(who) });
        if (!Array.isArray(who.body) || !who.body[0]) return json({ ok: true, known: false, tickets: [] });
        const r = await fd(env, `/tickets?requester_id=${who.body[0].id}&order_by=created_at&order_type=desc&per_page=10`);
        if (!r.ok) return json({ ok: false, error: fdProblem(r) });
        return json({ ok: true, tickets: (r.body || []).map((t) => ({ id: t.id, subject: t.subject, status: t.status, group_id: t.group_id, email_config_id: t.email_config_id, created_at: t.created_at })) });
      }

      if (path === '/api/fd/test-ticket' && request.method === 'POST') {
        // Creates one labelled test ticket addressed to an approved test address, and lists it as a test ticket.
        if (session.role !== 'admin') return json({ error: 'forbidden' }, 403);
        if (!env.FRESHDESK_API_KEY) return json({ ok: false, error: 'The Freshdesk key is not set on the Worker.' });
        const b = await request.json().catch(() => ({}));
        const email = String(b.email || '').trim().toLowerCase();
        const mailbox = String(b.mailbox || '').trim().toLowerCase();
        if (!EMAIL.test(email) || (mailbox && !EMAIL.test(mailbox))) return json({ error: 'bad_request' }, 400);
        const okd = await rpc(env, 'cms_api_write_test', { p_action: 'email_ok', p_email: email });
        if (!okd || !okd.ok) return json({ ok: false, error: 'That address is not on the list of approved test addresses.' }, 403);
        const want = mailbox || okd.reply_agent_email;
        const configs = await fd(env, '/email_configs?per_page=100');
        const cfg = configs.ok && Array.isArray(configs.body) ? configs.body.find((c) => String(c.reply_email || '').toLowerCase() === want) : null;
        if (!cfg) return json({ ok: false, error: 'Freshdesk has no mailbox with that address.' });
        const payload = { email, subject: 'CMS send test, please ignore', description: '<div>Test ticket created from the Myanmar CMS. Please ignore; it will be deleted.</div>', status: 2, priority: 1, source: 2, email_config_id: cfg.id };
        if (cfg.group_id) payload.group_id = cfg.group_id;
        const r = await fd(env, '/tickets', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        const id = r.ok && r.body ? r.body.id : null;
        await fdLog(env, id || 0, session.email, 'create_test', { email, mailbox: cfg.reply_email, group_id: cfg.group_id || null }, r.ok, r.ok ? null : fdProblem(r));
        if (!id) return json({ ok: false, error: fdProblem(r) });
        await rpc(env, 'cms_api_write_test', { p_action: 'add', p_ticket: id });
        return json({ ok: true, ticket: id, mailbox: cfg.reply_email });
      }

      if (path === '/api/new-ticket' && request.method === 'GET') {
        const c = await rpc(env, 'cms_api_create_check', { p_actor: session.email, p_role: session.role || '', p_email: null });
        return json({ enabled: !!(c && c.enabled), tests: (c && c.tests) || [], insurers: ((c && c.insurers) || []).map((i) => ({ key: i.key, name: i.name, types: i.types || [] })) });
      }
      if (path === '/api/tickets/new' && request.method === 'POST') return await fdCreate(env, request, session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/edit$/);
      if (m && request.method === 'GET') return await fdEdit(env, Number(m[1]), session);
      m = path.match(/^\/api\/tickets\/(\d{1,12})\/update$/);
      if (m && request.method === 'POST') return await fdUpdate(env, request, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/type$/);
      if (m && request.method === 'POST') return await fdType(env, request, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/compose$/);
      if (m && request.method === 'GET') return await fdCompose(env, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/reply$/);
      if (m && request.method === 'POST') return await fdReply(env, request, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/note$/);
      if (m && request.method === 'POST') return await fdNote(env, request, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/fields$/);
      if (m && request.method === 'POST') return await fdFields(env, request, Number(m[1]), session);

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/status$/);
      if (m && request.method === 'POST') {
        const gate = await fdGate(env, Number(m[1]), session);
        if (gate.stop) return gate.stop;
        const b = await request.json().catch(() => ({}));
        return json(await fdSetStatus(env, Number(m[1]), Number(b.status), session, gate.check));
      }

      m = path.match(/^\/api\/tickets\/(\d{1,12})\/delete-test$/);
      if (m && request.method === 'POST') {
        const gate = await fdGate(env, Number(m[1]), session);
        if (gate.stop) return gate.stop;
        if (!gate.check.test || session.role !== 'admin') return json({ ok: false, error: 'Only a ticket listed as a test ticket can be deleted from here.' }, 403);
        const r = await fd(env, `/tickets/${Number(m[1])}`, { method: 'DELETE' });
        await fdLog(env, Number(m[1]), session.email, 'delete_test', {}, r.ok, r.ok ? null : fdProblem(r));
        if (r.ok) await rpc(env, 'cms_api_write_test', { p_action: 'remove', p_ticket: Number(m[1]) }).catch(() => null);
        // If the sync had already brought the test ticket in, take it out of the CMS as well.
        if (r.ok) await rpc(env, 'cms_api_test_ticket_gone', { p_ticket: Number(m[1]), p_actor: session.email }).catch(() => null);
        return json(r.ok ? { ok: true } : { ok: false, error: fdProblem(r) });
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
