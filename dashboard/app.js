// Ulink Myanmar CMS dashboard. Plain JavaScript, no build step.
// Every value from the server is written with textContent, never as HTML.
(function () {
  'use strict';

  var PAGE = 50;
  var TABS = [['open', 'Open'], ['needs_reply', 'Needs reply'], ['complaints', 'Complaints'], ['unlinked', 'Unlinked'], ['overdue', 'Overdue'], ['closed', 'Closed'], ['all', 'All']];
  var KPIS = [['open', 'Open cases'], ['needs_reply', 'Needs reply'], ['complaints', 'Open complaints'], ['unlinked', 'Unlinked'], ['overdue', 'Overdue in Freshdesk'], ['closed', 'Closed']];
  var VIEWS = [['summary', 'Summary'], ['all', 'Everything'], ['email', 'Emails'], ['notes', 'Notes']];
  var STAGES = [['intake', 'Received'], ['documents', 'Documents'], ['assessment', 'Assessment'], ['payment', 'Payment'], ['end', 'Closed']];
  var ROLE = { primary: 'Claim / LOG', complaint: 'Complaint', noc: 'NOC', other: 'Other' };
  var WAITING = { ulink: 'Ulink', member: 'the member', provider: 'the provider', insurer: 'the insurer', none: 'nobody' };

  var state = { tab: 'open', insurer: '', q: '', offset: 0, total: 0, caseId: null, data: null, view: 'summary', lang: 'en', me: null, briefTries: 0 };
  var listTimer = null, briefTimer = null, searchTimer = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function add(parent) { for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]); return parent; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function show(n, on) { n.hidden = !on; }
  function btn(label, cls, fn) { var b = el('button', cls || 'btn', label); b.type = 'button'; b.addEventListener('click', fn); return b; }
  function initials(name) {
    var parts = String(name || '?').trim().split(/\s+/).filter(function (p) { return !/^(daw|u|ko|ma|dr\.?|mr\.?|ms\.?)$/i.test(p); });
    return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }
  function fmt(ts) {
    var d = new Date(ts);
    if (!ts || isNaN(d)) return '';
    return d.toLocaleString('en-GB', { timeZone: 'Asia/Yangon', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function ago(ts) {
    if (!ts) return '';
    var mins = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    if (mins < 1440) return Math.round(mins / 60) + ' h ago';
    return Math.round(mins / 1440) + ' d ago';
  }
  function toast(text) { var t = $('toast'); t.textContent = text; show(t, true); setTimeout(function () { show(t, false); }, 3200); }
  function copy(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(done || 'Copied.'); }, function () { toast('Could not copy. Select the text and copy it by hand.'); });
    } else { toast('Could not copy. Select the text and copy it by hand.'); }
  }

  function api(path, options) {
    options = options || {};
    var init = { method: options.method || 'GET', credentials: 'same-origin', headers: {} };
    if (init.method !== 'GET') {
      init.headers['content-type'] = 'application/json';
      init.headers['x-requested-with'] = 'cms';
      init.body = JSON.stringify(options.body || {});
    }
    return fetch('/api' + path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401 && path !== '/auth/login') { showLogin(); throw new Error('signed out'); }
        if (!res.ok) { var e = new Error(data.error || 'request failed'); e.status = res.status; throw e; }
        return data;
      });
    });
  }
  function act(promise, done, after) {
    return promise.then(function (res) {
      if (res && res.ok === false) { toast(res.error || 'Could not do that.'); return; }
      if (done) toast(done);
      if (after) after(res); else loadCase(state.caseId);
    }).catch(function (e) { if (e.message !== 'signed out') toast('Something went wrong. Nothing was changed.'); });
  }

  // ---------- login ----------
  function showLogin() {
    stopTimers();
    show($('app'), false); show($('login'), true);
    $('login-email').focus();
  }
  $('login-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    $('login-error').textContent = '';
    api('/auth/login', { method: 'POST', body: { email: $('login-email').value, password: $('login-password').value } })
      .then(function () { $('login-password').value = ''; start(); })
      .catch(function (e) {
        var msg = 'Could not sign in. Check the email and password.';
        if (e.status === 423) msg = 'This account is locked for 15 minutes after too many wrong passwords.';
        if (e.status === 429) msg = 'Too many attempts. Wait a minute and try again.';
        if (e.status >= 500) msg = 'The server is not available. Try again shortly.';
        $('login-error').textContent = msg;
      });
  });
  $('logout').addEventListener('click', function () { api('/auth/logout', { method: 'POST' }).catch(function () {}).then(showLogin); });

  // ---------- list ----------
  function setTab(t) { state.tab = t; state.offset = 0; renderTabs(); loadSummary(); loadList(); }
  function renderTabs() {
    var nav = clear($('tabs'));
    TABS.forEach(function (t) {
      var b = btn(t[1], ' ', function () { setTab(t[0]); });
      if (state.tab === t[0]) b.setAttribute('aria-current', 'true');
      nav.appendChild(b);
    });
  }
  function loadSummary() {
    return api('/summary' + (state.insurer ? '?insurer=' + encodeURIComponent(state.insurer) : '')).then(function (s) {
      var box = clear($('kpis'));
      KPIS.forEach(function (k) {
        var b = btn('', 'kpi ' + k[0] + (state.tab === k[0] ? ' active' : ''), function () { setTab(k[0]); });
        add(b, el('span', 'n', s[k[0]] == null ? 0 : s[k[0]]), el('span', 'l', k[1]));
        box.appendChild(b);
      });
      var sel = $('insurer');
      if (!sel.options.length) {
        sel.appendChild(new Option('All insurers', ''));
        (s.insurers || []).forEach(function (i) { sel.appendChild(new Option(i.name, i.key)); });
      }
      var name = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : 'All insurers';
      $('list-title').textContent = state.insurer ? name + ' cases' : 'All cases';
      var sync = s.sync || {};
      $('sync').textContent = 'Freshdesk synced ' + (ago(sync.last_run) || 'not yet') + '. ' +
        (sync.waiting_for_detail ? sync.waiting_for_detail + ' tickets are still loading their emails.' : 'Every ticket has its emails loaded.');
    });
  }
  function flags(r) {
    var td = el('td');
    if (r.needs_reply) td.appendChild(el('span', 'pill amber', 'Needs reply'));
    if (r.overdue) td.appendChild(el('span', 'pill red', 'Overdue'));
    if (r.has_complaint) td.appendChild(el('span', 'pill red', 'Complaint'));
    if (r.conflict) td.appendChild(el('span', 'pill violet', 'Check link')); else if (r.unlinked) td.appendChild(el('span', 'pill grey', 'Unlinked'));
    return td;
  }
  function loadList() {
    var qs = '?tab=' + state.tab + '&limit=' + PAGE + '&offset=' + state.offset;
    if (state.insurer) qs += '&insurer=' + encodeURIComponent(state.insurer);
    if (state.q) qs += '&q=' + encodeURIComponent(state.q);
    return api('/cases' + qs).then(function (data) {
      state.total = data.total || 0;
      var body = clear($('rows'));
      (data.rows || []).forEach(function (r) {
        var tr = el('tr'); tr.tabIndex = 0;
        var c = el('td', 'case-cell'); add(c, el('strong', null, r.claim_id || r.case_ref), el('span', null, r.ticket_type || r.subject || ''));
        var m = el('td'); add(m, add(el('div', 'member-cell'), el('span', 'avatar soft', initials(r.member_name)), el('span', null, r.member_name || 'Not recorded')));
        var st = el('td'); st.appendChild(el('span', 'pill ' + (r.status === 'closed' ? 'green' : 'teal'), r.status_label || r.status));
        add(tr, c, m, el('td', null, r.insurer || ''), st, flags(r), el('td', 'num', r.ticket_count), el('td', null, ago(r.last_activity_at)));
        function open() { location.hash = '#/case/' + r.id; }
        tr.addEventListener('click', open);
        tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') open(); });
        body.appendChild(tr);
      });
      show($('empty'), !(data.rows || []).length);
      $('page-info').textContent = (state.total ? state.offset + 1 : 0) + ' to ' + Math.min(state.offset + PAGE, state.total) + ' of ' + state.total;
      $('prev').disabled = state.offset <= 0;
      $('next').disabled = state.offset + PAGE >= state.total;
    });
  }
  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - PAGE); loadList(); });
  $('next').addEventListener('click', function () { state.offset += PAGE; loadList(); });
  $('insurer').addEventListener('change', function () { state.insurer = this.value; state.offset = 0; if (state.caseId) location.hash = ''; else { loadSummary(); loadList(); } });
  $('search').addEventListener('input', function () {
    var v = this.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.q = v; state.offset = 0;
      if (v) { state.tab = 'all'; renderTabs(); }
      if (state.caseId) location.hash = ''; else loadList();
    }, 350);
  });

  // ---------- case ----------
  function brief() { var c = state.data.chronology; return c && c.status !== 'requested' && c.overview ? c : null; }
  function guidance() { return state.data.guidance || {}; }
  function briefPending() { var c = state.data.chronology; return !c || c.status === 'requested' || (!c.overview && c.status !== 'failed'); }
  function aiHead(title) { return add(el('div', 'panel-head'), el('h2', null, title), el('span', 'ai-tag', 'AI')); }
  function skeleton(box) { add(box, el('div', 'skeleton w80'), el('div', 'skeleton'), el('div', 'skeleton w60')); }

  function renderHero() {
    var d = state.data, c = d.case;
    var main = d.tickets.filter(function (t) { return t.role === 'primary'; }).pop() || d.tickets[d.tickets.length - 1] || {};
    var head = clear($('case-head'));
    var top = el('div', 'hero-top');
    add(top, el('h1', null, c.member_name || c.case_ref), el('span', 'pill ' + (c.status === 'closed' ? 'green' : ''), main.status || (c.status === 'closed' ? 'Closed' : 'Open')));
    if (c.needs_reply) top.appendChild(el('span', 'pill amber', 'Needs reply'));
    if (c.has_complaint) top.appendChild(el('span', 'pill red', 'Complaint'));
    if (main.overdue) top.appendChild(el('span', 'pill red', 'Overdue in Freshdesk'));
    head.appendChild(top);
    head.appendChild(el('div', 'sub', [c.insurer, c.claim_id ? 'Claim ' + c.claim_id : null, main.type, d.tickets.length + (d.tickets.length === 1 ? ' ticket' : ' tickets'), 'opened ' + fmt(c.opened_at)].filter(Boolean).join('  ·  ')));
    var idx = -1;
    STAGES.forEach(function (s, i) { if (s[0] === main.stage) idx = i; });
    if (c.status === 'closed') idx = STAGES.length - 1;
    if (idx >= 0) {
      var bar = el('div', 'stages');
      STAGES.forEach(function (s, i) { bar.appendChild(el('div', 'stage' + (i < idx ? ' done' : i === idx ? ' now' : ''), s[1])); });
      head.appendChild(bar);
    }
  }

  function renderMember() {
    var box = clear($('member-card')), b = brief();
    add(box, aiHead('What to tell the member'));
    if (!b) { if (state.data.chronology && state.data.chronology.status === 'failed') box.appendChild(el('p', 'muted', 'The assistant could not read this case. Use the history below.')); else skeleton(box); return; }
    var o = b.overview || {};
    var text = state.lang === 'mm' ? o.member_update_mm : o.member_update_en;
    box.appendChild(el('p', 'say' + (state.lang === 'mm' ? ' mm' : ''), text || 'Nothing to pass on yet.'));
    var row = el('div', 'row');
    add(row, btn(state.lang === 'mm' ? 'Show in English' : 'မြန်မာလို ပြရန်', 'btn tiny', function () { state.lang = state.lang === 'mm' ? 'en' : 'mm'; renderMember(); }),
      btn('Copy', 'btn tiny', function () { copy(text || ''); }), el('span', 'muted small', 'Check against Freshdesk before quoting amounts or dates.'));
    box.appendChild(row);
  }

  function renderBrief() {
    var box = clear($('brief-card')), b = brief(), g = guidance();
    var head = aiHead('Case brief');
    head.appendChild(btn('Refresh', 'btn tiny', function () { act(api('/cases/' + state.caseId + '/brief', { method: 'POST' }), 'The assistant is re-reading this case.', function () { state.data.chronology = { status: 'requested' }; state.briefTries = 0; renderAi(); pollBrief(); }); }));
    box.appendChild(head);
    if (!b) {
      if (state.data.chronology && state.data.chronology.status === 'failed') box.appendChild(el('p', 'muted', 'The assistant could not write a brief for this case. Press Refresh to try again.'));
      else { box.appendChild(el('p', 'muted small', 'The assistant is reading this case. This usually takes under a minute.')); skeleton(box); }
      return;
    }
    var o = (b.overview || {}).overview || {}, dl = el('dl', 'kv');
    [['Request', o.request], ['People', o.people], ['Status', o.current_status], ['Latest', (b.overview || {}).latest_update]].forEach(function (p) {
      if (p[1]) add(dl, el('dt', null, p[0]), el('dd', null, p[1]));
    });
    var pend = (g.pending_items || {}).pending || {};
    if (pend.waiting_on) add(dl, el('dt', null, 'Waiting on'), el('dd', null, (WAITING[pend.waiting_on] || pend.waiting_on) + ((pend.items || []).filter(Boolean).length ? ': ' + pend.items.filter(Boolean).join('; ') : '')));
    box.appendChild(dl);
    var risks = (g.risk_flags || []).filter(Boolean);
    if (risks.length) { box.appendChild(el('h3', null, 'Watch out')); risks.forEach(function (r) { box.appendChild(el('p', null, r)); }); }
    box.appendChild(el('p', 'muted small', 'Written ' + ago(b.generated_at) + ' from ' + state.data.events.length + ' entries. The assistant can be wrong: the history below is the record.'));
  }

  function renderSteps() {
    var box = clear($('steps-card')), steps = (guidance().next_steps || []).filter(function (s) { return s && s.text; });
    add(box, aiHead('Next steps'));
    if (briefPending()) { skeleton(box); return; }
    if (!steps.length) { box.appendChild(el('p', 'muted', 'Nothing suggested right now.')); return; }
    steps.forEach(function (s) {
      var card = el('div', 'step');
      add(card, el('strong', null, s.text), el('div', 'why', s.why || ''));
      var send = function (resolution, msg) { return function () { act(api('/cases/' + state.caseId + '/steps', { method: 'POST', body: { key: s.key, text: s.text, resolution: resolution } }), msg); }; };
      add(card, add(el('div', 'row'), btn('Done', 'btn tiny', send('resolved', 'Marked as done.')), btn('Not needed', 'btn tiny', send('not_required', 'Removed. It will not be suggested again for this case.'))));
      box.appendChild(card);
    });
  }

  function renderDocs() {
    var box = clear($('docs-card')), docs = ((guidance().pending_items || {}).documents || []).filter(function (x) { return x && x.name; });
    add(box, aiHead('Documents'));
    if (briefPending()) { skeleton(box); return; }
    if (!docs.length) { box.appendChild(el('p', 'muted', 'No document requests found in this case.')); return; }
    var tone = { received: 'green', requested: 'amber', missing: 'red' };
    docs.forEach(function (x) {
      var row = el('div', 'doc'), left = el('div');
      add(left, el('strong', null, x.name), el('div', 'note', x.note || ''));
      add(row, left, el('span', 'pill ' + (tone[x.status] || 'grey'), x.status || 'unknown'));
      box.appendChild(row);
    });
  }

  function renderReply() {
    var box = $('reply-card'), r = (guidance().suggested_replies || [])[0];
    show(box, !!(r && r.body));
    if (!r || !r.body) return;
    clear(box);
    add(box, aiHead('Draft reply'));
    if (r.subject) box.appendChild(el('strong', null, r.subject));
    box.appendChild(el('div', 'reply', r.body));
    add(box, add(el('div', 'row'), btn('Copy reply', 'btn primary tiny', function () { copy(r.body, 'Reply copied. Paste it into Freshdesk and check it before sending.'); }), el('span', 'muted small', 'Sent from Freshdesk, not from here.')));
  }

  function kind(e) { return e.type === 'note' ? 'notes' : 'email'; }
  function label(e) { return { ticket_created: 'Ticket opened', email_in: 'Email received', email_out: 'Email sent by Ulink', note: 'Internal note' }[e.type] || e.type; }
  function eventNode(e) {
    var item = el('div', 'event ' + (e.direction || ''));
    item.id = 'ev-' + e.id;
    add(item, add(el('div', 'event-head'), el('strong', null, label(e)), el('span', 'muted small', fmt(e.at)), el('span', 'pill grey', 'Ticket ' + e.ticket_id)));
    if (e.title && e.type === 'ticket_created') item.appendChild(el('div', 'muted', e.title));
    if (e.body) {
      var body = el('p', 'event-body', e.body);
      item.appendChild(body);
      if (e.body.length > 420 || e.body.split('\n').length > 6) {
        var more = btn('Show all', 'linklike', function () { more.textContent = body.classList.toggle('open') ? 'Show less' : 'Show all'; });
        item.appendChild(more);
      }
    }
    if (e.attachments && e.attachments.length) {
      var ul = el('ul', 'files');
      e.attachments.forEach(function (a) { ul.appendChild(el('li', null, a.name || 'file')); });
      item.appendChild(ul);
    }
    return item;
  }
  function jumpTo(prefix) {
    var ev = state.data.events.filter(function (e) { return 'e_' + String(e.id).slice(0, 8) === prefix; })[0];
    if (!ev) { toast('That entry is no longer in this case.'); return; }
    state.view = 'all'; renderHistory();
    var node = $('ev-' + ev.id);
    if (node) { node.scrollIntoView({ block: 'center' }); node.classList.add('flash'); }
  }
  function renderHistory() {
    var d = state.data, nav = clear($('filters')), box = clear($('timeline'));
    VIEWS.forEach(function (v) {
      var n = v[0] === 'summary' ? '' : ' (' + (v[0] === 'all' ? d.events.length : d.events.filter(function (e) { return kind(e) === v[0]; }).length) + ')';
      var b = btn(v[1] + n, ' ', function () { state.view = v[0]; renderHistory(); });
      if (state.view === v[0]) b.setAttribute('aria-current', 'true');
      nav.appendChild(b);
    });
    if (state.view === 'summary') {
      var b = brief(), lines = b ? (b.chronology || []).slice().reverse() : [];
      if (!b) { if (briefPending()) skeleton(box); else box.appendChild(el('p', 'muted', 'No summary yet. Open Everything to read the original messages.')); return; }
      if (!lines.length) { box.appendChild(el('p', 'muted', 'Nothing to summarise yet.')); return; }
      lines.forEach(function (l) {
        var row = el('div', 'line'), right = el('div');
        add(right, el('div', null, l.text), btn('See original', 'linklike', function () { jumpTo(l.source); }));
        add(row, el('div', 'when', fmt(l.at)), right);
        box.appendChild(row);
      });
      return;
    }
    var list = d.events.filter(function (e) { return state.view === 'all' || kind(e) === state.view; });
    if (!list.length) box.appendChild(el('p', 'muted', 'Nothing here yet.'));
    list.forEach(function (e) { box.appendChild(eventNode(e)); });
  }

  function renderTickets() {
    var d = state.data, box = clear($('tickets'));
    d.tickets.forEach(function (t) {
      var card = el('div', 'ticket'), top = el('div');
      add(top, el('strong', null, 'Ticket ' + t.ticket_id + '  '), el('span', 'pill', ROLE[t.role] || t.role), el('span', 'pill ' + (t.is_final ? 'green' : 'grey'), t.status || ''));
      if (t.needs_reply) top.appendChild(el('span', 'pill amber', 'Needs reply'));
      var why = t.link_reason === 'own case' ? (d.tickets.length > 1 ? 'First ticket of this case' : 'Not linked to another ticket')
        : 'Linked by ' + (t.link_reason || 'unknown') + (t.link_status === 'conflict' ? ' (matches more than one case, please check)' : '');
      add(card, top, el('div', 'small', t.subject || ''), el('div', 'muted small', 'Opened ' + fmt(t.created_at) + ' · ' + why));
      var actions = el('div', 'ticket-actions');
      if (t.web_url && /^https:\/\/[a-z0-9-]+\.freshdesk\.com\//.test(t.web_url)) {
        var a = el('a', null, 'Open in Freshdesk'); a.href = t.web_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        actions.appendChild(a);
      }
      if (t.needs_reply) actions.appendChild(btn('Mark handled', 'btn tiny', function () { act(api('/tickets/' + t.ticket_id + '/handled', { method: 'POST' }), 'Marked as handled.'); }));
      if (d.tickets.length > 1) actions.appendChild(btn('Unlink', 'btn tiny', function () {
        if (window.confirm('Remove ticket ' + t.ticket_id + ' from this case? It will become its own case.')) act(api('/tickets/' + t.ticket_id + '/unlink', { method: 'POST' }), 'Ticket removed from this case.');
      }));
      card.appendChild(actions);
      box.appendChild(card);
    });
    var c = d.case, rec = clear($('record'));
    [['Case reference', c.case_ref], ['Claim number', c.claim_id], ['Policy number', c.policy_no], ['Member', c.member_name], ['Insurer', c.insurer], ['Opened', fmt(c.opened_at)], ['Last activity', fmt(c.last_activity_at)]].forEach(function (p) {
      if (p[1]) add(rec, el('dt', null, p[0]), el('dd', null, p[1]));
    });
  }

  function loadKnowledge() {
    return api('/cases/' + state.caseId + '/knowledge').then(function (items) {
      var box = clear($('knowledge'));
      (items || []).forEach(function (k) {
        var row = el('div', 'know');
        add(row, el('div', null, k.body), el('div', 'muted small', ({ general: 'All cases', client: 'This insurer', 'case': 'This case' })[k.scope] + ' · ' + (k.status === 'approved' ? 'in use' : 'waiting for a team leader')));
        if (state.me && state.me.role === 'admin') {
          var review = function (decision, msg) { return function () { act(api('/knowledge/' + k.id + '/review', { method: 'POST', body: { decision: decision } }), msg, loadKnowledge); }; };
          add(row, add(el('div', 'row'), k.status === 'pending' ? btn('Approve', 'btn tiny', review('approve', 'Approved. The assistant will use it from the next brief.')) : null, btn('Remove', 'btn tiny', review('retire', 'Removed.'))));
        }
        box.appendChild(row);
      });
    }).catch(function () {});
  }
  $('know-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var body = $('know-body').value.trim();
    if (body.length < 5) return;
    act(api('/cases/' + state.caseId + '/knowledge', { method: 'POST', body: { scope: $('know-scope').value, body: body } }), 'Saved.', function (res) {
      $('know-body').value = '';
      toast(res && res.status === 'approved' ? 'Saved and in use.' : 'Saved. A team leader needs to approve it.');
      loadKnowledge();
    });
  });

  function renderAi() { renderMember(); renderBrief(); renderSteps(); renderDocs(); renderReply(); if (state.view === 'summary') renderHistory(); }
  function renderCase() { renderHero(); renderAi(); renderHistory(); renderTickets(); }

  function pollBrief() {
    clearTimeout(briefTimer);
    if (!state.caseId || !briefPending() || state.briefTries > 20) return;
    briefTimer = setTimeout(function () {
      state.briefTries++;
      api('/cases/' + state.caseId).then(function (d) {
        if (!state.caseId) return;
        state.data = d;
        if (briefPending()) pollBrief(); else renderCase();
      }).catch(function () {});
    }, 6000);
  }
  function loadCase(id) {
    return api('/cases/' + encodeURIComponent(id)).then(function (d) {
      state.data = d;
      renderCase();
      loadKnowledge();
      // No brief yet (for example a closed case): ask for one, then wait for it.
      if (!d.chronology) api('/cases/' + id + '/brief', { method: 'POST' }).catch(function () {});
      state.briefTries = 0;
      pollBrief();
    }).catch(function (e) {
      if (e.message === 'signed out') return;
      toast(e.status === 404 ? 'That case no longer exists. It may have been merged into another case.' : 'Could not load the case.');
      location.hash = '';
    });
  }
  $('link-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var n = Number($('link-ticket').value.trim());
    if (!n) return;
    $('link-ticket').value = '';
    act(api('/cases/' + state.caseId + '/link', { method: 'POST', body: { ticket_id: n } }), 'Ticket ' + n + ' linked to this case.');
  });
  $('back').addEventListener('click', function () { location.hash = ''; });

  // ---------- routing and refresh ----------
  function route() {
    var m = location.hash.match(/^#\/case\/([0-9a-f-]{36})$/i);
    state.caseId = m ? m[1] : null;
    clearTimeout(briefTimer);
    show($('list-view'), !state.caseId); show($('case-view'), !!state.caseId);
    if (state.caseId) { state.view = 'summary'; state.lang = 'en'; loadCase(state.caseId); window.scrollTo(0, 0); }
    else { loadSummary(); loadList(); }
  }
  window.addEventListener('hashchange', route);
  function stopTimers() { clearInterval(listTimer); clearTimeout(briefTimer); listTimer = null; }
  function startPolling() {
    clearInterval(listTimer);
    // One light refresh a minute, only while the list is on screen and the tab is visible.
    listTimer = setInterval(function () {
      if (document.hidden || state.caseId) return;
      loadSummary().catch(function () {}); loadList().catch(function () {});
    }, 60000);
  }
  function start() {
    api('/me').then(function (me) {
      state.me = me;
      $('who').textContent = me.name || me.email;
      $('who-initials').textContent = initials(me.name || me.email);
      show($('login'), false); show($('app'), true);
      renderTabs(); route(); startPolling();
    }).catch(function () { /* showLogin already ran on 401 */ });
  }
  start();
}());
