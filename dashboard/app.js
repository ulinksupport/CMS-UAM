// Ulink Myanmar CMS dashboard. Plain JavaScript, no build step.
// Version of the dashboard files, raised with every update: document.body.dataset.build shows what is live.
try { document.body.dataset.build = '44'; } catch (e) { /* body not ready: harmless */ }
// Every value from the server is written with textContent, never as HTML.
(function () {
  'use strict';

  var PAGE = 50;
  // The five cards are the main filters. Closed and All sit to the side because they are used less.
  var TABS = [];   // the lists that used to sit here as small buttons now live in the side menu
  // The side menu. [key, label, icon, kind]; kind 'tab' is a case list, 'page' is its own page.
  var MENU = [
    ['Everything', [['all', 'All cases', '\u2630', 'tab']]],
    ['Work queue', [['act', 'Act now', '\u26A1', 'tab'], ['turn', 'Ulink\u2019s turn', '\u21A9', 'tab'], ['open', 'Open cases', '\u25A4', 'tab']]],
    ['Follow up', [['complaints', 'Complaints', '\u2691', 'tab'], ['unlinked', 'Links to check', '\u26D3', 'tab'], ['overdue', 'Overdue', '\u23F0', 'tab'], ['sla', 'SLA', '\u23F1', 'page']]],
    ['Closing', [['due', 'Assess after 3 reminders', '\u2713', 'page'], ['close', 'Ready to close', '\u2714', 'tab'], ['stale', 'Quiet 60+ days', '\u263E', 'tab']]],
    ['Records', [['closed', 'Closed cases', '\u25A3', 'tab'], ['sent', 'Changes from the CMS', '\u270E', 'page']]],
    ['Help', [['help', 'Shortcuts and guide', '?', 'page']]]
  ];
  // One line under the list title saying exactly which cases the list holds, so nobody has to guess what is left out.
  var LISTS = {
    all: 'Every case in the CMS, open and closed, latest activity first. Use the other lists to narrow it down.',
    act: 'Open cases where the next step is ours and it is late or the member is unhappy. A part of Ulink\u2019s turn.',
    turn: 'Open cases where the next step is ours. A part of Open cases.',
    open: 'Every case that still has a ticket open in Freshdesk, whoever the next step is with.',
    complaints: 'Open cases that include a complaint ticket.',
    unlinked: 'Open cases where a ticket may belong with another case and a person should confirm.',
    overdue: 'Cases with a ticket Freshdesk itself has marked overdue.',
    close: 'Open cases the assistant reads as finished. Check, then close the ticket.',
    stale: 'Open cases with no email or note for 60 days or more.',
    needs_reply: 'Open cases where the last message came from outside and nobody has answered yet.',
    closed: 'Cases where every ticket is closed in Freshdesk.'
  };
  var KPIS = [['act', 'Act now'], ['turn', 'Ulink\u2019s turn'], ['open', 'Open cases'], ['complaints', 'Open complaints'], ['unlinked', 'Links to check'], ['overdue', 'Overdue in Freshdesk']];
  var ASKS = ['What is the latest on this case?', 'What is still missing, and who are we waiting for?', 'Draft a short update for the member in Burmese', 'Summarise this case in five lines for a handover'];
  var VIEWS = [['summary', 'Story'], ['all', 'Everything'], ['email', 'Emails'], ['notes', 'Notes'], ['files', 'Files']];
  var ACTOR = { member: 'Member', provider: 'Provider', insurer: 'Insurer', ulink: 'Ulink' };
  var DIRECTION = { email_in: 'Email in', email_out: 'Email out', ticket_created: 'New ticket', note: 'Internal note' };
  var STAGE_NAME = { intake: 'Received', documents: 'Documents', assessment: 'Assessment', approved: 'Approved', rejected: 'Rejected', payment: 'Payment', paid: 'Paid', complaint: 'Complaint', closed: 'Closed' };
  // The brief marks only the line where a stage starts. Carry it forward in time, so every line knows its stage (lines are newest first).
  function stageOfLines(lines) {
    var out = [], now = lines.some(function (l) { return STAGE_NAME[l.stage]; }) ? 'intake' : null;
    for (var i = lines.length - 1; i >= 0; i--) { if (STAGE_NAME[lines[i].stage]) now = lines[i].stage; out[i] = now; }
    return out;
  }
  function srcIds(src) { return String(src || '').split(/[\s,;]+/).filter(Boolean); }
  // One plain line about money, from the tickets themselves (no AI): approved amount and how far payment has got.
  function paymentLine() {
    var d = state.data, out = [];
    d.tickets.forEach(function (t) {
      var fl = t.fields || {}, amt = String(fl.cf_approved_claim_amount == null ? '' : fl.cf_approved_claim_amount).trim();
      if (!amt || /^[-0.\s]*$/.test(amt)) return;
      var st = String(t.status || ''), pay = /JD4-Closed/i.test(st) ? 'payment stage closed (' + st + ')' : /JD4-Pending Payment/i.test(st) ? 'waiting for payment' : /JD4-Error/i.test(st) ? 'payment error (' + st + ')' : /JD4/i.test(st) ? 'with the payment team (' + st + ')' : /^(closed|resolved)$/i.test(st.trim()) ? 'ticket closed; Freshdesk does not show whether it was paid' : 'no payment status yet';
      out.push('Ticket ' + t.ticket_id + ': approved ' + amt + ', ' + pay);
    });
    return out.length ? out.join('  \u00b7  ') : '';
  }
  var FACTS = [['cf_claim_amount', 'Claimed'], ['cf_approved_claim_amount', 'Approved'], ['cf_log_amount', 'LOG amount'], ['cf_hospital_name', 'Hospital'], ['cf_treatment_date', 'Treatment'], ['cf_complete_claim_date', 'Documents complete'], ['cf_claims_assessment_date', 'Assessed']];
  var STAGES = [['intake', 'Received'], ['documents', 'Documents'], ['assessment', 'Assessment'], ['payment', 'Payment'], ['end', 'Closed']];
  var ROLE = { primary: 'Claim / LOG', complaint: 'Complaint', noc: 'NOC', other: 'Other' };
  var WAITING = { ulink: 'Ulink', member: 'the member', provider: 'the provider', insurer: 'the insurer', none: 'nobody' };

  var state = { tab: 'open', sort: '', order: [], insurer: '', q: '', offset: 0, total: 0, caseId: null, data: null, view: 'summary', lang: 'en', me: null, briefTries: 0 };
  var listTimer = null, briefTimer = null, searchTimer = null;
  var caseCache = {}, listCache = {}, asking = false, warmTimer = null, warmedKey = null;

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

  var slowCount = 0;
  function slowBar(d) {
    slowCount = Math.max(0, slowCount + d);
    var bar = $('slow-bar');
    if (!bar) {
      bar = el('div', 'slow-bar'); bar.id = 'slow-bar'; bar.setAttribute('role', 'status');
      add(bar, el('span', null, 'This is taking longer than usual.'), btn('Reload', 'btn tiny', function () { location.reload(); }));
      document.body.appendChild(bar);
    }
    show(bar, slowCount > 0);
  }
  function api(path, options) {
    options = options || {};
    var init = { method: options.method || 'GET', credentials: 'same-origin', headers: {} };
    if (init.method !== 'GET') {
      init.headers['content-type'] = 'application/json';
      init.headers['x-requested-with'] = 'cms';
      init.body = JSON.stringify(options.body || {});
    }
    // If the browser or the network holds a request for several seconds, say so and offer a reload instead of a silent wait.
    var slow = init.method === 'GET' && !options.quiet ? setTimeout(function () { slowBar(1); slow = 'shown'; }, 6000) : null;
    var settle = function () { if (slow === 'shown') slowBar(-1); else if (slow) clearTimeout(slow); slow = null; };
    return fetch('/api' + path, init).then(function (res) { settle(); return res; }, function (e) { settle(); throw e; }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401 && path !== '/auth/login') { showLogin(); throw new Error('signed out'); }
        if (!res.ok) { var e = new Error(data.error || 'request failed'); e.status = res.status; e.data = data; throw e; }
        return data;
      });
    });
  }
  function act(promise, done, after) {
    return promise.then(function (res) {
      if (res && res.ok === false) { toast(res.error || 'Could not do that.'); return; }
      if (done) toast(done);
      listCache = {};
      if (after) after(res); else loadCase(state.caseId);
    }).catch(function (e) { if (e.message !== 'signed out') toast('Something went wrong. Nothing was changed.'); });
  }

  // ---------- login ----------
  function showLogin() {
    stopTimers(); hint(false); caseCache = {}; listCache = {};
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
  function remember() { try { sessionStorage.setItem('cms_view', JSON.stringify({ tab: state.tab, sort: state.sort, insurer: state.insurer })); } catch (e) { /* optional */ } }
  function recall() { try { var v = JSON.parse(sessionStorage.getItem('cms_view') || '{}'); if (v.tab) state.tab = v.tab; state.sort = v.sort || ''; state.insurer = v.insurer || ''; } catch (e) { /* optional */ } }
  function setTab(t) { state.tab = t; state.offset = 0; remember(); renderTabs(); if (location.hash && location.hash !== '#') { location.hash = ''; return; } loadSummary(); loadList(); renderMenu(); }

  // ---------- side menu ----------
  function menuOpen(on) { $('side').classList.toggle('open', on); show($('side-shade'), on); $('menu-open').setAttribute('aria-expanded', on ? 'true' : 'false'); }
  function renderMenu() {
    var nav = clear($('side-nav')), s = state.summary || {}, here = state.page || (state.caseId ? null : state.tab);
    MENU.forEach(function (group) {
      nav.appendChild(el('div', 'side-group', group[0]));
      group[1].forEach(function (it) {
        var b = el('button', 'side-link' + (here === it[0] ? ' current' : '')); b.type = 'button'; b.title = it[1];
        add(b, el('span', 'ico', it[2]), el('span', 'lbl', it[1]));
        var n = it[0] === 'due' ? state.dueCount : it[0] === 'sla' ? state.slaLate : s[it[0]];
        if ((it[3] === 'tab' && n != null) || ((it[0] === 'due' || it[0] === 'sla') && n != null)) b.appendChild(el('span', 'cnt' + ((it[0] === 'act' || it[0] === 'overdue' || it[0] === 'sla') && n > 0 ? ' hot' : ''), String(n)));
        if (here === it[0]) b.setAttribute('aria-current', 'page');
        b.addEventListener('click', function () { menuOpen(false); if (it[3] === 'page') location.hash = '#/' + it[0]; else setTab(it[0]); });
        nav.appendChild(b);
      });
    });
  }
  $('menu-open').addEventListener('click', function () { menuOpen(!$('side').classList.contains('open')); });
  $('side-shade').addEventListener('click', function () { menuOpen(false); });
  $('side-collapse').addEventListener('click', function () {
    var narrow = !document.body.classList.contains('side-narrow');
    document.body.classList.toggle('side-narrow', narrow);
    try { localStorage.setItem('cms_side', narrow ? 'narrow' : 'wide'); } catch (e) { /* optional */ }
  });
  try { if (localStorage.getItem('cms_side') === 'narrow') document.body.classList.add('side-narrow'); } catch (e) { /* optional */ }

  // ---------- pages reached from the menu ----------
  function table(heads, rows) {
    var wrap = el('div', 'panel table-wrap page-wrap'), t = el('table', 'page-table'), h = el('tr'), b = el('tbody');
    heads.forEach(function (x) { h.appendChild(el('th', null, x)); });
    add(t, add(el('thead'), h), b); rows.forEach(function (r) { b.appendChild(r); }); wrap.appendChild(t);
    return wrap;
  }
  function pageDue(box) {
    skeleton(box);
    api('/due-to-close').then(function (d) {
      if (state.page !== 'due') return;
      clear(box); state.dueCount = (d.rows || []).length; renderMenu();
      $('page-sub').textContent = 'Waiting for documents, third reminder sent ' + d.days + ' or more days ago, and no message from the member since. Proceed with claim assessment in IAS with the documents available. Close the ticket only after the claim is paid or rejected in IAS.' +
        (d.automatic ? ' Warning: automatic closing is switched on. Tell the system owner.' : '');
      if (!d.rows.length) { box.appendChild(el('div', 'panel empty', 'No ticket is past its third reminder today.')); return; }
      box.appendChild(table(['Member', 'Claim or ticket', 'Third reminder', 'Waiting', 'Next step'], d.rows.map(function (r) {
        var tr = el('tr'); tr.tabIndex = 0;
        var go = function () { if (r.case_id) location.hash = '#/case/' + r.case_id; };
        tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
        var who = el('td'); add(who, el('strong', r.member_name ? '' : 'unnamed', r.member_name || 'Name not recorded'), el('small', 'block muted', r.insurer || ''));
        var next = el('td'); next.appendChild(el('span', 'pill teal', 'Assess in IAS with the documents available'));
        add(tr, who, el('td', null, r.claim_id || 'Ticket ' + r.ticket_id), el('td', null, fmt(r.third_reminder_at)), el('td', null, Math.floor(r.days_since) + ' days'), next);
        return tr;
      })));
    }).catch(function (e) { if (e.message !== 'signed out') { clear(box); box.appendChild(el('div', 'panel empty', 'Could not load this list. Try again in a moment.')); } });
  }
  // Freshdesk refused to close a ticket because fields are empty: open the update form with Closed chosen, so they can be filled in and saved together.
  function closeBlocked(r, ticket, host, closedStatus) {
    var old = host.querySelector('.close-blocked'); if (old) old.parentNode.removeChild(old);
    var wrap = el('div', 'close-blocked'), t = ((state.data || {}).tickets || []).filter(function (x) { return x.ticket_id === ticket; })[0];
    wrap.appendChild(el('p', 'small', r.error));
    if (t && r.can_fill && state.me && state.me.updates) wrap.appendChild(btn('Fill them in and close', 'btn primary tiny', function () { openUpdate(t, closedStatus); }));
    host.appendChild(wrap);
  }
  // ---------- SLA ----------
  var SLA_STATE = { breached: ['Overdue', 'red'], soon: ['Due soon', 'amber'], ok: ['On track', 'green'], paused: ['Waiting for documents', 'grey'], met: ['On time', 'green'], late: ['Late', 'red'] };
  function span(ms) {
    var m = Math.max(1, Math.round(Math.abs(ms) / 60000)), h = Math.round(m / 60), d = Math.round(h / 24);
    return m < 60 ? m + ' min' : h < 48 ? h + (h === 1 ? ' hour' : ' hours') : d + ' days';
  }
  function slaWhen(x) {
    var due = new Date(x.due_at).getTime(), end = x.stopped_at ? new Date(x.stopped_at).getTime() : Date.now();
    if (x.state === 'paused') return 'Not counting now';
    if (x.stopped_at) return end < due ? 'Done on time' : 'Done ' + span(end - due) + ' late';
    return end < due ? span(due - end) + ' left' : span(end - due) + ' late';
  }
  // A limit counted in days ends at midnight, so show the last day itself and not 00:00 of the day after.
  function slaDue(x) { return fmt(new Date(new Date(x.due_at).getTime() - 60000).toISOString()); }
  function share(met, late) { return met + late ? Math.round(100 * met / (met + late)) + '%' : '\u2013'; }
  function loadSla(days) {
    var q = [state.insurer ? 'insurer=' + encodeURIComponent(state.insurer) : '', 'days=' + (days || state.slaDays || 30)].filter(Boolean).join('&'), who = state.insurer;
    return api('/sla?' + q).then(function (d) { if (state.insurer === who) { state.sla = d; } return d; });
  }
  // Three views on one page: the alerts to work on, the patterns behind them, and the results against each target.
  function pageSla(box) {
    var tab = state.slaTab || 'alerts', keep = { alerts: 'slaAlerts', patterns: 'slaPat', results: 'sla' }[tab];
    var load = { alerts: loadAlerts, patterns: loadPatterns, results: loadSla }[tab], draw = { alerts: drawAlerts, patterns: drawPatterns, results: drawSla }[tab];
    clear(box); $('page-sub').textContent = '';
    var tabs = el('div', 'tabs small-tabs sla-tabs'), host = el('div');
    [['alerts', 'Alerts'], ['patterns', 'Alert patterns'], ['results', 'Results by SLA']].forEach(function (x) {
      var b = btn(x[1], ' ', function () { state.slaTab = x[0]; pageSla(box); }); if (x[0] === tab) b.setAttribute('aria-current', 'true'); tabs.appendChild(b);
    });
    add(box, tabs, host);
    if (state[keep]) draw(host, state[keep]); else skeleton(host);
    load().then(function (d) { if (state.page === 'sla' && (state.slaTab || 'alerts') === tab && !host.querySelector('.ack-form')) draw(host, d); })
      .catch(function (e) { if (e.message !== 'signed out' && !state[keep]) { clear(host); host.appendChild(el('div', 'panel empty', 'Could not load this page. Try again in a moment.')); } });
  }
  function insurerQuery(more) { var q = [state.insurer ? 'insurer=' + encodeURIComponent(state.insurer) : '', more || ''].filter(Boolean).join('&'); return q ? '?' + q : ''; }
  function seenAlert(n) { try { if (n != null) localStorage.setItem('cms_sla_seen', String(Math.max(n, seenAlert()))); return Number(localStorage.getItem('cms_sla_seen')) || 0; } catch (e) { return 0; } }
  function loadAlerts() {
    var who = state.insurer;
    return api('/sla/alerts' + insurerQuery(), { quiet: true }).then(function (d) {
      if (state.insurer !== who) return d;
      state.slaAlerts = d; state.slaLate = d.counts['new']; state.slaCases = {};
      d.alerts.forEach(function (x) { if (x.case_id && state.slaCases[x.case_id] !== 'overdue') state.slaCases[x.case_id] = x.level; });
      if (state.page === 'sla' && (state.slaTab || 'alerts') === 'alerts') seenAlert(d.newest || 0);
      renderMenu(); alertNotice(); return d;
    });
  }
  // A strip at the top of every page when alerts have come in that this person has not looked at yet.
  function alertNotice() {
    var bar = clear($('sla-notice')), d = state.slaAlerts, last = seenAlert();
    var fresh = d ? d.alerts.filter(function (x) { return x.id > last && !x.ack_at; }) : [], late = fresh.filter(function (x) { return x.level === 'overdue'; }).length;
    show(bar, fresh.length > 0); if (!fresh.length) return;
    add(bar, el('span', null, fresh.length + (fresh.length === 1 ? ' new SLA alert: ' : ' new SLA alerts: ') + [late ? late + ' overdue' : '', fresh.length - late ? (fresh.length - late) + ' due soon' : ''].filter(Boolean).join(', ')),
      btn('See alerts', 'btn tiny', function () { state.slaTab = 'alerts'; if (state.page === 'sla') pageSla($('page-body')); else location.hash = '#/sla'; }),
      btn('Dismiss', 'btn tiny ghost', function () { seenAlert(d.newest || 0); alertNotice(); }));
  }
  var CLOCKS = [['', 'All SLAs'], ['ack', 'First reply'], ['processing', 'Claim processing'], ['settlement', 'Claim settlement'], ['complaint', 'Complaint'], ['log', 'LOG']];
  function clockPicker(redraw) {
    var s = el('select'); s.setAttribute('aria-label', 'Which SLA'); CLOCKS.forEach(function (o) { s.appendChild(new Option(o[1], o[0])); });
    s.value = state.slaClock || ''; s.addEventListener('change', function () { state.slaClock = s.value; redraw(); }); return s;
  }
  // Why this alert exists: when the clock started, what is still missing, which limit applies, and anything a person should check.
  function proofLines(x) {
    var p = x.proof, box = el('div', 'proof'); if (!p) return box;
    var line = function (label, text, open) { box.appendChild(add(el('div', open ? 'open' : null), el('span', 'muted', label + ': '), el('span', null, text))); };
    line(p.started, fmt(x.started_at));
    (p.steps || []).forEach(function (s) { var v = s.at ? fmt(s.at) : s.text || ''; line(s.label, v || 'not recorded', !v); });
    line('Limit', (p.limit || '') + (p.why ? ' Used because: ' + p.why + '.' : ''));
    if (x.check) box.appendChild(add(el('div', 'check'), el('span', 'pill amber', 'Please check'), el('span', null, x.check)));
    return box;
  }
  function whyButton(tr, x, cols) {
    var b = btn('Why?', 'btn tiny why', function (ev) {
      ev.stopPropagation();
      var next = tr.nextSibling; if (next && next.classList.contains('proof-row')) { next.parentNode.removeChild(next); b.setAttribute('aria-expanded', 'false'); return; }
      var row = el('tr', 'plain proof-row'), td = el('td'); td.colSpan = cols; td.appendChild(proofLines(x)); row.appendChild(td); tr.parentNode.insertBefore(row, tr.nextSibling); b.setAttribute('aria-expanded', 'true');
    }); b.setAttribute('aria-expanded', 'false'); return b;
  }
  function drawAlerts(box, d) {
    var redraw = function () { drawAlerts(box, d); }, c = d.counts, pick = state.alertPick || 'new';
    clear(box);
    $('page-sub').textContent = 'An alert comes up when a time limit is close (one day before, or 3 to 8 hours for short limits) and again when it passes. It clears by itself when the work is done in Freshdesk. Checked ' + ago(d.at) + '.';
    var tests = { 'new': function (x) { return !x.ack_at; }, overdue: function (x) { return x.level === 'overdue'; }, soon: function (x) { return x.level === 'soon'; }, handled: function (x) { return !!x.ack_at; }, check: function (x) { return !!x.check; } };
    var names = { 'new': 'Nobody on it yet', overdue: 'Overdue', soon: 'Due soon', handled: 'Being handled', check: 'Please check' }, tiles = el('div', 'kpis');
    ['new', 'overdue', 'soon', 'check', 'handled'].forEach(function (k) {
      tiles.appendChild(add(btn('', 'kpi sla-' + (k === 'overdue' ? 'breached' : k) + (pick === k ? ' active' : ''), function () { state.alertPick = k; redraw(); }), el('span', 'n', c[k] || 0), el('span', 'l', names[k])));
    });
    tiles.appendChild(add(el('div', 'kpi still sla-ok'), el('span', 'n', c.cleared), el('span', 'l', 'Cleared, last 7 days'))); box.appendChild(tiles);
    if (pick === 'check') box.appendChild(el('p', 'muted small', 'Something in Freshdesk is missing or does not match for these, so look at the ticket before counting them as late.'));
    var rows = d.alerts.filter(function (x) { return tests[pick](x) && (!state.slaClock || x.clock === state.slaClock); });
    box.appendChild(add(el('div', 'sla-head'), el('h2', null, names[pick] + ' (' + rows.length + ')'), clockPicker(redraw)));
    if (!rows.length) { box.appendChild(el('div', 'panel empty', 'No alerts here right now.')); return; }
    box.appendChild(table(['Member', 'Claim or ticket', 'SLA', 'Due by', 'Time', 'Who is on it'], rows.map(function (x) {
      var tr = el('tr'), who = el('td'), no = el('td'), rule = el('td'), t = el('td'), on = el('td', 'ack-cell'), go = function () { if (x.case_id) location.hash = '#/case/' + x.case_id; };
      tr.tabIndex = 0; tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && ev.target === tr) go(); });
      add(who, el('strong', x.member_name ? '' : 'unnamed', x.member_name || 'Name not recorded'), el('small', 'block muted', x.insurer));
      add(no, el('span', null, x.claim_id || 'Ticket ' + x.ticket_id), el('small', 'block muted', (x.claim_id ? 'Ticket ' + x.ticket_id + ', ' : '') + (x.status || '')));
      add(rule, el('span', null, x.rule), add(el('div', 'why-line'), whyButton(tr, x, 6), x.check ? el('span', 'pill amber', 'Please check') : null)); rule.title = x.text;
      var st = { due_at: x.due_at, state: x.level === 'overdue' ? 'breached' : 'soon' }; t.appendChild(el('span', 'pill ' + SLA_STATE[st.state][1], slaWhen(st)));
      on.addEventListener('click', function (ev) { ev.stopPropagation(); });
      var send = function (body, b) {
        b.disabled = true;
        api('/sla/alerts/' + x.id + '/handled', { method: 'POST', body: body }).then(function (r) {
          b.disabled = false; if (!r || r.ok === false) { toast((r && r.error) || 'Not saved.'); if (!r) return; }
          return loadAlerts().then(function (n) { if (state.page === 'sla' && box.parentNode) drawAlerts(box, n); });
        }).catch(function (e) { b.disabled = false; if (e.message !== 'signed out') toast('Not saved. Check the connection and try again.'); });
      };
      if (x.ack_at) add(on, el('span', null, x.ack_by), el('small', 'block muted', ago(x.ack_at) + (x.ack_note ? ': ' + x.ack_note : '')), btn('Undo', 'btn tiny', function () { send({ undo: true }, this); }));
      else on.appendChild(btn('I\u2019m on it', 'btn tiny', function () {
        var f = el('form', 'ack-form'), i = el('input'), b = el('button', 'btn tiny primary', 'Save'); i.type = 'text'; i.maxLength = 300; i.placeholder = 'Note (optional)'; i.setAttribute('aria-label', 'Note for this alert'); b.type = 'submit';
        add(clear(on), add(f, i, b)); i.focus(); f.addEventListener('submit', function (ev) { ev.preventDefault(); send({ note: i.value }, b); });
      }));
      return add(tr, who, no, rule, el('td', null, slaDue(x)), t, on);
    }))).classList.add('sla-open');
  }
  function loadPatterns(days) {
    var who = state.insurer;
    return api('/sla/patterns' + insurerQuery('days=' + (days || state.slaDays || 30))).then(function (d) { if (state.insurer === who) state.slaPat = d; return d; });
  }
  var WEEKDAY = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], BAND = ['', 'Before noon', 'Noon to 5 pm', 'After 5 pm'];
  function pct(n, of) { return of ? Math.round(100 * n / of) : 0; }
  // A bar with its number beside it, so the table can be read without the bar.
  function meter(n, of, max) {
    var td = el('td', 'meter'), track = el('span', 'track'), fill = el('span', 'fill'), v = of ? 100 * n / of : 0;
    fill.style.width = (max ? Math.min(100, 100 * v / max) : 0) + '%'; track.setAttribute('aria-hidden', 'true'); td.title = n + ' of ' + of;
    return add(td, el('strong', null, of ? Math.round(v) + '%' : '\u2013'), add(track, fill), el('small', 'muted', n + ' of ' + of));
  }
  function meterTable(title, rows) {
    var max = Math.max.apply(null, rows.map(function (x) { return x[2] ? 100 * x[1] / x[2] : 0; }).concat([1]));
    var t = table([title, 'Went overdue'], rows.map(function (x) { return add(el('tr', 'plain'), el('td', null, x[0]), meter(x[1], x[2], max)); })); t.classList.add('sla-rules'); return t;
  }
  // The few sentences worth reading first. Each is only said when there are enough cases behind it.
  function standsOut(p) {
    var out = [], ty = (p.types || []).filter(function (x) { return x.due >= 15; }), all = ty.reduce(function (a, x) { return { due: a.due + x.due, overdue: a.overdue + x.overdue }; }, { due: 0, overdue: 0 });
    ty.forEach(function (x) { var rest = pct(all.overdue - x.overdue, all.due - x.due); if (x.type !== 'Not recorded' && x.overdue >= 10 && pct(x.overdue, x.due) >= 2 * rest) out.push(x.type + ' claims go over the processing limit ' + pct(x.overdue, x.due) + '% of the time (' + x.overdue + ' of ' + x.due + '), against ' + rest + '% for the others.'); });
    var move = p.rules.filter(function (x) { return x.before && x.before.due >= 20 && x.due >= 20; }).map(function (x) { return { x: x, a: pct(x.overdue, x.due), z: pct(x.before.overdue, x.before.due) }; });
    move.filter(function (m) { return Math.abs(m.a - m.z) >= 8; }).sort(function (m, n) { return Math.abs(n.a - n.z) - Math.abs(m.a - m.z); }).slice(0, 3).forEach(function (m) { out.push(m.x.name + ' is getting ' + (m.a > m.z ? 'worse' : 'better') + ': ' + m.a + '% overdue, against ' + m.z + '% in the period before.'); });
    var big = p.rules.filter(function (x) { return x.overdue; }).sort(function (a, b) { return b.overdue - a.overdue; })[0];
    if (big) out.push(big.name + ' causes the most overdue alerts: ' + big.overdue + ' of ' + p.overdue + '.');
    var worst = p.rules.filter(function (x) { return x.due >= 20 && x.overdue; }).sort(function (a, b) { return b.overdue / b.due - a.overdue / a.due; })[0];
    if (worst && worst !== big) out.push(worst.name + ' goes overdue most often: ' + pct(worst.overdue, worst.due) + '% of the time (' + worst.overdue + ' of ' + worst.due + ').');
    var late = (p.stages || []).filter(function (x) { return x.over && x.n >= 5; })[0], fine = (p.stages || []).filter(function (x) { return !x.over && x.n >= 5; })[0];
    if (late && late.to_assessed != null) out.push('In late claims most of the time goes ' + (late.to_assessed >= late.to_approved ? 'before the JD2 assessment is done' : 'between the JD2 assessment and approval') + ': usually ' + late.to_assessed + ' days to assess, then ' + late.to_approved + ' to approve' + (fine ? '. Claims on time take ' + fine.to_assessed + ' and ' + fine.to_approved + '.' : '.'));
    var h = (p.hours || []).filter(function (x) { return x.due >= 30; }), eve = h.filter(function (x) { return x.band === 3; })[0], day = h.filter(function (x) { return x.band !== 3; }).reduce(function (a, x) { return { due: a.due + x.due, overdue: a.overdue + x.overdue }; }, { due: 0, overdue: 0 });
    if (eve && day.due && pct(eve.overdue, eve.due) >= 1.5 * pct(day.overdue, day.due) && eve.overdue >= 10) out.push('First replies, complaints and LOG requests that arrive after 5 pm go overdue ' + pct(eve.overdue, eve.due) + '% of the time, against ' + pct(day.overdue, day.due) + '% earlier in the day.');
    var long = p.overdue ? p.bands.more : 0; if (p.overdue >= 10) out.push(pct(p.bands.d1, p.overdue) + '% of overdue items ran less than a day over the limit; ' + pct(long, p.overdue) + '% ran a week or more over.');
    return out;
  }
  function dayName(day) { var d = new Date(day + 'T06:00:00Z'); return WEEKDAY[d.getUTCDay() || 7] + ', ' + fmt(day + 'T06:00:00Z').split(',')[0]; }
  // Opens the overdue items behind one line of the patterns, so anyone can check the number.
  function openLate(box, insurer, days, name, query) {
    var key = null; [].slice.call($('insurer').options).forEach(function (o) { if (o.text === insurer) key = o.value; });
    var back = function () { if (state.slaPat) drawPatterns(box, state.slaPat); };
    clear(box); box.appendChild(add(el('div', 'sla-head'), el('h2', null, insurer + ': ' + name + ', overdue'), btn('\u2190 Back to the patterns', 'btn', back))); var host = el('div'); box.appendChild(host); skeleton(host); window.scrollTo(0, 0);
    api('/sla/late?' + (key ? 'insurer=' + encodeURIComponent(key) + '&' : '') + 'days=' + days + '&' + query).then(function (d) {
      if (!host.parentNode || state.page !== 'sla') return;
      clear(host);
      if (!d.rows.length) { host.appendChild(el('div', 'panel empty', 'Nothing was overdue here.')); return; }
      host.appendChild(el('p', 'muted small', d.total + ' in the last ' + days + ' days. Not done yet first, then the latest finished.' + (d.total > d.rows.length ? ' The first ' + d.rows.length + ' are shown.' : '')));
      host.appendChild(table(['Member', 'Claim or ticket', 'SLA', 'Due by', 'Time'], d.rows.map(function (x) {
        var tr = el('tr'), who = el('td'), no = el('td'), rule = el('td'), t = el('td'), go = function () { if (x.case_id) location.hash = '#/case/' + x.case_id; };
        tr.tabIndex = 0; tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && ev.target === tr) go(); });
        add(who, el('strong', x.member_name ? '' : 'unnamed', x.member_name || 'Name not recorded')); add(no, el('span', null, x.claim_id || 'Ticket ' + x.ticket_id), el('small', 'block muted', (x.claim_id ? 'Ticket ' + x.ticket_id + ', ' : '') + (x.status || '')));
        add(rule, el('span', null, x.rule), add(el('div', 'why-line'), whyButton(tr, x, 5), x.check ? el('span', 'pill amber', 'Please check') : null)); t.appendChild(el('span', 'pill ' + SLA_STATE[x.state][1], slaWhen(x)));
        return add(tr, who, no, rule, el('td', null, slaDue(x)), t);
      }))).classList.add('sla-open');
    }).catch(function (e) { if (e.message !== 'signed out' && host.parentNode) { clear(host); host.appendChild(el('div', 'panel empty', 'Could not load this list. Try again in a moment.')); } });
  }
  function opens(tr, go) { tr.className = ''; tr.tabIndex = 0; tr.title = 'See these tickets'; tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); }); return tr; }
  function drawPatterns(box, d) {
    clear(box);
    $('page-sub').textContent = 'Every time limit that came due in the last ' + d.days + ' days, worked out from Freshdesk, so it also covers the time before alerts existed. Claims waiting for documents are not counted. Click a line to see the tickets behind it.';
    var days = el('div', 'tabs small-tabs');
    [7, 30, 90].forEach(function (n) { var b = btn('Last ' + n + ' days', ' ', function () { state.slaDays = n; loadPatterns(n).then(function (x) { if (state.page === 'sla' && state.slaTab === 'patterns') drawPatterns(box, x); }).catch(function () { toast('Could not load that period.'); }); }); if (d.days === n) b.setAttribute('aria-current', 'true'); days.appendChild(b); });
    box.appendChild(add(el('div', 'sla-head'), el('span', 'muted small', 'Choose one insurer at the top of the page to see it alone.'), days));
    if (!d.insurers.length) { box.appendChild(el('div', 'panel empty', 'No time limit came due in this period.')); return; }
    d.insurers.forEach(function (p) {
      box.appendChild(add(el('div', 'sla-head'), el('h2', null, p.insurer)));
      var tiles = el('div', 'kpis');
      [['ok', p.due, 'Time limits that came due'], ['soon', p.warned, 'Reached the due-soon alert'], ['breached', p.overdue, 'Went overdue'], ['breached', pct(p.overdue, p.due) + '%', 'Share that went overdue'], ['breached', p.open, 'Overdue and still not done']].forEach(function (t) { tiles.appendChild(add(el('div', 'kpi still sla-' + t[0]), el('span', 'n', t[1]), el('span', 'l', t[2]))); });
      box.appendChild(tiles);
      var next = (p.coming || []).filter(function (x) { return x.n; });
      if (next.length) {
        var top = Math.max.apply(null, next.map(function (x) { return x.n; }));
        var ct = table(['Limits coming up', 'Open items', 'Which SLA'], next.map(function (x) {
          var td = el('td', 'meter'), track = el('span', 'track'), fill = el('span', 'fill'); fill.style.width = 100 * x.n / top + '%'; track.setAttribute('aria-hidden', 'true');
          return add(el('tr', 'plain'), el('td', null, dayName(x.day)), add(td, el('strong', null, x.n), add(track, fill)), el('td', 'muted small', x.rules));
        })); ct.classList.add('sla-rules', 'sla-coming'); box.appendChild(ct);
      }
      var say = standsOut(p); if (say.length) { var ul = el('ul', 'help-list'); say.forEach(function (x) { ul.appendChild(el('li', null, x)); }); box.appendChild(add(el('div', 'panel sla-say'), el('h3', null, 'What stands out'), ul)); }
      var max = Math.max.apply(null, p.rules.map(function (x) { return 100 * x.overdue / x.due; }).concat([1]));
      var t = table(['SLA', 'Went overdue', 'Period before', 'Due-soon alerts', 'Still not done', 'Usual delay'], p.rules.map(function (x) {
        var row = el('tr', 'plain'), b4 = x.before && x.before.due ? pct(x.before.overdue, x.before.due) + '%' : '\u2013';
        if (x.overdue) opens(row, function () { openLate(box, p.insurer, d.days, x.name, 'rule=' + x.key); });
        return add(row, add(el('td'), el('strong', null, x.name)), meter(x.overdue, x.due, max), el('td', null, b4), el('td', null, x.warned), el('td', x.open ? 'sla-bad' : null, x.open), el('td', null, x.late_days == null ? '\u2013' : x.late_days + ' days'));
      })); t.classList.add('sla-rules', 'sla-pat'); box.appendChild(t);
      var g = el('div', 'pat-grid'), b = p.bands || {};
      if ((p.types || []).length > 1) {
        var tm = Math.max.apply(null, p.types.map(function (x) { return 100 * x.overdue / x.due; }).concat([1]));
        var tt = table(['Claim type (claim processing)', 'Went overdue'], p.types.map(function (x) { var row = add(el('tr', 'plain'), el('td', null, x.type), meter(x.overdue, x.due, tm)); return x.overdue ? opens(row, function () { openLate(box, p.insurer, d.days, x.type + ' claims, claim processing', 'type=' + encodeURIComponent(x.type)); }) : row; }));
        tt.classList.add('sla-rules'); g.appendChild(tt);
      }
      g.appendChild(meterTable('Day it arrived', (p.weekdays || []).map(function (x) { return [WEEKDAY[x.day], x.overdue, x.due]; })));
      if ((p.hours || []).length) g.appendChild(meterTable('Time it arrived (replies, complaints, LOG)', p.hours.map(function (x) { return [BAND[x.band], x.overdue, x.due]; })));
      g.appendChild(meterTable('Week the limit came due', (p.weeks || []).map(function (x) { return ['From ' + fmt(x.week + 'T06:00:00Z').split(',')[0], x.overdue, x.due]; })));
      if (p.overdue) { var bt = meterTable('How late', [['Less than 1 day', b.d1, p.overdue], ['1 to 3 days', b.d3, p.overdue], ['3 to 7 days', b.d7, p.overdue], ['7 days or more', b.more, p.overdue]]); bt.querySelectorAll('th')[1].textContent = 'Share of overdue'; g.appendChild(bt); }
      if ((p.stuck || []).length) { var st = table(['Where the overdue ones are now', 'Tickets'], p.stuck.map(function (x) { return add(el('tr', 'plain'), el('td', null, x.status), el('td', null, x.n)); })); st.classList.add('sla-rules'); g.appendChild(st); }
      if ((p.repeat || []).length) { var rt = table(['Cases overdue more than once', 'Times'], p.repeat.map(function (x) {
        var tr = el('tr'), go = function () { location.hash = '#/case/' + x.case_id; }; tr.tabIndex = 0; tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
        return add(tr, add(el('td'), el('span', null, x.member_name || 'Name not recorded'), el('small', 'block muted', (x.claim_id || x.case_ref || '') + ' \u00B7 ' + x.rules)), el('td', null, x.n));
      })); rt.classList.add('sla-rules'); g.appendChild(rt); }
      box.appendChild(g);
    });
  }
  function drawSla(box, d) {
    clear(box);
    $('page-sub').textContent = 'Worked out from Freshdesk, ' + ago(d.at) + '. Working days are Monday to Friday, without Myanmar public holidays.';
    var tiles = el('div', 'kpis'), c = d.counts, pick = state.slaPick || 'all';
    [['breached', c.breached, 'Overdue now'], ['soon', c.soon, 'Due soon'], ['ok', c.ok, 'On track'], ['paused', c.paused, 'Waiting for documents'], ['met', share(c.met, c.late), 'Done on time, last ' + d.days + ' days']].forEach(function (t) {
      var can = t[0] === 'breached' || t[0] === 'soon';
      var n = can ? btn('', 'kpi sla-' + t[0] + (pick === t[0] ? ' active' : ''), function () { state.slaPick = pick === t[0] ? 'all' : t[0]; drawSla(box, d); }) : el('div', 'kpi still sla-' + t[0]);
      add(n, el('span', 'n', t[1]), el('span', 'l', t[2])); tiles.appendChild(n);
    });
    box.appendChild(tiles);

    var head = el('div', 'sla-head'), clocks = clockPicker(function () { drawSla(box, d); });
    var rows = d.open.filter(function (x) { return (pick === 'all' || x.state === pick) && (!state.slaClock || x.clock === state.slaClock); });
    add(head, el('h2', null, (pick === 'breached' ? 'Overdue' : pick === 'soon' ? 'Due soon' : 'Due soon and overdue') + ' (' + rows.length + ')'), clocks); box.appendChild(head);
    if (!rows.length) box.appendChild(el('div', 'panel empty', 'Nothing here right now.'));
    else box.appendChild(table(['Member', 'Claim or ticket', 'SLA', 'Due by', 'Time'], rows.map(function (x) {
      var tr = el('tr'); tr.tabIndex = 0;
      var go = function () { if (x.case_id) location.hash = '#/case/' + x.case_id; };
      tr.addEventListener('click', go); tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
      var who = el('td'), no = el('td'), rule = el('td'), t = el('td');
      add(who, el('strong', x.member_name ? '' : 'unnamed', x.member_name || 'Name not recorded'), el('small', 'block muted', x.insurer));
      add(no, el('span', null, x.claim_id || 'Ticket ' + x.ticket_id), el('small', 'block muted', (x.claim_id ? 'Ticket ' + x.ticket_id + ', ' : '') + (x.status || '')));
      add(rule, el('span', null, x.rule), x.hint ? el('small', 'block muted', x.hint) : null);
      add(t, el('span', 'pill ' + SLA_STATE[x.state][1], slaWhen(x)));
      return add(tr, who, no, rule, el('td', null, slaDue(x)), t);
    }))).classList.add('sla-open');

    var bar = el('div', 'sla-head'), days = el('div', 'tabs small-tabs');
    [7, 30, 90].forEach(function (n) { var b = btn('Last ' + n + ' days', ' ', function () { state.slaDays = n; loadSla(n).then(function (x) { if (state.page === 'sla' && state.slaTab === 'results') drawSla(box, x); }).catch(function () { toast('Could not load that period.'); }); }); if (d.days === n) b.setAttribute('aria-current', 'true'); days.appendChild(b); });
    add(bar, el('h2', null, 'Results by SLA'), days); box.appendChild(bar);
    var names = d.rules.map(function (x) { return x.insurer; }).filter(function (x, i, a) { return a.indexOf(x) === i; });
    names.forEach(function (name) {
      var t = table([name, 'Overdue now', 'Due soon', 'On track', 'Done on time', 'Usual time'], d.rules.filter(function (x) { return x.insurer === name; }).map(function (x) {
        var tr = el('tr', 'plain'), what = el('td'), n = x.met + x.late, res = el('td');
        add(what, el('strong', null, x.name), el('small', 'block muted', x.text));
        add(res, el('strong', null, share(x.met, x.late)), n ? el('small', 'block muted', x.met + ' of ' + n) : null);
        return add(tr, what, el('td', x.breached ? 'sla-bad' : null, x.breached), el('td', null, x.soon), el('td', null, x.ok), res, el('td', null, x.typical_days == null ? '\u2013' : x.typical_days + ' days'));
      })); t.classList.add('sla-rules'); box.appendChild(t);
    });
    if (d.weeks.length) {
      box.appendChild(add(el('div', 'sla-head'), el('h2', null, 'Done on time, week by week')));
      var w = table(['Week starting', 'Done on time', 'On time', 'Late'], d.weeks.slice().reverse().map(function (x) {
        return add(el('tr', 'plain'), el('td', null, fmt(x.week + 'T06:00:00Z').split(',')[0]), add(el('td'), el('strong', null, share(x.met, x.late))), el('td', null, x.met), el('td', null, x.late));
      })); w.classList.add('sla-rules'); box.appendChild(w);
    }
    box.appendChild(el('p', 'muted small', 'Usual time is the middle value in calendar days. Freshdesk rarely records the payment date, so Claim settlement uses the day the ticket closed. Voided claims, provider-portal notices and test tickets are not counted.'));
  }
  // The clocks of the open case, in the side column.
  function loadCaseSla(id) {
    show($('sla-card'), false);
    api('/cases/' + id + '/sla').then(function (list) {
      if (state.caseId !== id || !Array.isArray(list) || !list.length) return;
      var card = clear($('sla-card')); card.appendChild(el('h2', null, 'SLA'));
      list.slice(0, 8).forEach(function (x) {
        var row = el('div', 'sla-line'), left = el('div');
        add(left, el('strong', null, x.rule), el('small', 'block muted', 'Ticket ' + x.ticket_id + (x.stopped_at ? '' : ', due by ' + slaDue(x))), x.hint && !x.stopped_at && !x.proof ? el('small', 'block muted', x.hint) : null);
        left.title = x.text; if (x.proof && !x.stopped_at) { var why = el('details', 'why-fold'); add(why, el('summary', null, 'Why?'), proofLines(x)); left.appendChild(why); }
        add(row, left, el('span', 'pill ' + SLA_STATE[x.state][1], slaWhen(x))); card.appendChild(row);
      });
      show(card, true);
    }).catch(function () { /* the case itself still works without this card */ });
  }
  function changeText(c) {
    var out = [], names = {}; EDIT_FIELDS.forEach(function (f) { names[f[0]] = f[1]; });
    if (c.status) out.push('status to ' + c.status); if (c.priority) out.push('priority to ' + c.priority); if (c.type) out.push('type to ' + c.type);
    if (c.tags_added) out.push('tag added: ' + c.tags_added.join(', ')); if (c.tags_removed) out.push('tag taken off: ' + c.tags_removed.join(', '));
    if (c.fields) out.push('filled in: ' + c.fields.map(function (k) { return names[k] || k; }).join(', '));
    return out.join('; ');
  }
  function pageSent(box) {
    skeleton(box);
    api('/writes').then(function (d) {
      if (state.page !== 'sent') return;
      clear(box);
      $('page-sub').textContent = 'Every note and ticket update made from the CMS, with who did it and whether Freshdesk accepted it.';
      if (!d.rows.length) { box.appendChild(el('div', 'panel empty', 'Nothing has been changed from the CMS yet.')); return; }
      var what = { reply: 'Reply sent', status: 'Status changed', note: 'Internal note added', fields: 'Closing fields filled in', create: 'Ticket created', type: 'Ticket type changed', update: 'Ticket updated', create_test: 'Test ticket created', delete_test: 'Test ticket deleted' };
      box.appendChild(table(['When', 'Who', 'What', 'Ticket', 'Result'], d.rows.map(function (r) {
        var tr = el('tr');
        if (r.case_id) { tr.tabIndex = 0; tr.addEventListener('click', function () { location.hash = '#/case/' + r.case_id; }); } else tr.className = 'plain';
        var w = el('td'); add(w, el('span', null, what[r.action] || r.action), el('small', 'block muted', r.action === 'reply' ? 'to ' + (r.to || '') + (r.files ? ', ' + r.files + ' file(s)' : '') : (r.changes ? changeText(r.changes) : r.status ? 'to ' + r.status : '')));
        var res = el('td'); res.appendChild(el('span', 'pill ' + (r.ok ? 'green' : 'red'), r.ok ? 'Done' : 'Refused')); if (!r.ok && r.error) res.appendChild(el('small', 'block muted', r.error));
        add(tr, el('td', null, fmt(r.at)), el('td', null, r.actor_name || r.actor), w, el('td', null, 'Ticket ' + r.ticket_id), res);
        return tr;
      })));
    }).catch(function (e) { if (e.message !== 'signed out') { clear(box); box.appendChild(el('div', 'panel empty', 'Could not load this list. Try again in a moment.')); } });
  }
  function pageHelp(box) {
    clear(box); $('page-sub').textContent = 'How the lists work, and the keys that save time.';
    var cards = [
      ['Where to start', ['All cases: every case in one list, open and closed. Search also looks through all of them.', 'Act now: cases waiting on Ulink that are late or have an unhappy member. Work these first.', 'Ulink\u2019s turn: everything where the next step is ours. Act now is a part of it.', 'Open cases: every case with a ticket still open. Ulink\u2019s turn is a part of it.']],
      ['Replying to a member', ['The CMS only drafts replies. It never sends an email.', 'Read the draft, change it if you need to, then press Copy and open ticket. Paste it into the reply box in Freshdesk and send it from there.', 'Add an internal note saves a private note on the ticket, signed with your name. The member never sees it.']],
      ['SLA alerts', ['Alerts: time limits that are close or have passed. Press I\u2019m on it so the team knows someone has it. The alert clears by itself when the work is done in Freshdesk.', 'Press Why? to see when the clock started, what is still missing and which limit applies. Please check means something in Freshdesk is missing or does not match.', 'Alert patterns: what is coming up, and where, when and why limits are missed, for each insurer. Click a line to see the tickets.', 'Working days are Monday to Friday, without Myanmar public holidays. A limit runs to the end of its last day, Myanmar time.', 'Claim processing starts when the documents are complete. It stops counting while we wait for more documents.', 'Click a line to open the case.']],
      ['Updating a ticket', ['On a case, press Update ticket to change the status, priority, type, tags or claim details. It is saved straight to Freshdesk.', 'The CMS sends no email, but Freshdesk\u2019s own rules may email the member when a status changes.', 'New tickets are created in Freshdesk, not here.', 'Changes from the CMS lists who changed what.']],
      ['Following up', ['Complaints: open cases that include a complaint ticket.', 'Links to check: tickets the system thinks belong together but wants a person to confirm.', 'Overdue in Freshdesk: tickets Freshdesk itself has marked overdue.']],
      ['Closing', ['Assess after 3 reminders: the third reminder went out and the member has not answered. These are not closed: the claim is assessed in IAS with the documents available, and the ticket closes after that.', 'Ready to close: cases the assistant reads as finished.', 'Quiet 60+ days: open cases nobody has touched for two months.']],
      ['On a case', ['Story is the short version; Everything shows every email and note in full.', 'Other cases for this member lists the same person\u2019s other claims, complaints and NOC tickets, newest first.', 'Every email appears in the Story. Lines marked Original wording were not summarised.', 'Ask about this case answers only from that case\u2019s own emails and notes.']],
      ['Keyboard', ['/ search', 'J and K move down and up a list, Enter opens', 'On a case: J next, K previous, A ask the assistant, Esc back']]
    ];
    var grid = el('div', 'help-grid');
    cards.forEach(function (c) { var p = el('div', 'panel'), ul = el('ul', 'help-list'); p.appendChild(el('h2', null, c[0])); c[1].forEach(function (x) { ul.appendChild(el('li', null, x)); }); p.appendChild(ul); grid.appendChild(p); });
    box.appendChild(grid);
  }
  var PAGES = { due: ['Third reminder passed: assess in IAS', pageDue], sla: ['SLA', pageSla], sent: ['Changes from the CMS', pageSent], help: ['Shortcuts and guide', pageHelp] };
  function renderTabs() {
    var nav = clear($('tabs'));
    TABS.forEach(function (t) {
      var b = btn(t[1], ' ', function () { setTab(t[0]); });
      if (state.tab === t[0]) b.setAttribute('aria-current', 'true');
      nav.appendChild(b);
    });
    show($('sort-wrap'), state.tab === 'act' || state.tab === 'turn' || state.tab === 'open');
    $('sort').value = state.sort;
  }
  $('sort').addEventListener('change', function () { state.sort = this.value; state.offset = 0; remember(); loadList(); });
  function wrote(r) {
    var td = el('td', 'last-msg'), i = r.last_in_at ? new Date(r.last_in_at).getTime() : 0, o = r.last_out_at ? new Date(r.last_out_at).getTime() : 0;
    if (!i && !o) return td;
    var theirs = i > o;
    add(td, el('span', theirs && r.status === 'open' && r.waiting_on === 'ulink' ? 'theirs' : '', theirs ? 'They wrote' : 'Ulink wrote'), el('small', null, ago(theirs ? r.last_in_at : r.last_out_at)));
    td.title = (r.last_in_at ? 'Last message received: ' + fmt(r.last_in_at) : 'No message received') + '\n' + (r.last_out_at ? 'Last message sent by Ulink: ' + fmt(r.last_out_at) : 'Ulink has not written yet');
    return td;
  }
  function loadSummary() {
    return api('/summary' + (state.insurer ? '?insurer=' + encodeURIComponent(state.insurer) : '')).then(function (s) {
      state.summary = s; renderMenu();
      var sy = s.sync || {}; $('side-sync').textContent = 'Freshdesk synced ' + (ago(sy.last_run) || 'not yet');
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
        sel.value = state.insurer;
      }
      var name = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : 'All insurers';
      $('list-title').textContent = state.insurer ? name + ' cases' : 'All cases';
      var sync = s.sync || {};
      $('sync').textContent = 'Freshdesk synced ' + (ago(sync.last_run) || 'not yet') + '. ' +
        (sync.waiting_for_detail ? sync.waiting_for_detail + ' tickets are still loading their emails.' : 'Every ticket has its emails loaded.') +
        (sync.briefs_failed > 20 ? ' The AI assistant is not answering right now, so ' + sync.briefs_failed + ' case briefs are out of date. Tell the system owner.'
          : sync.briefs_pending > 5 ? ' ' + sync.briefs_pending + ' case briefs are being rewritten.' : '') +
        (sync.older && sync.older.done === false ? ' Older tickets are still being loaded (' + (sync.older.loaded || 0) + ' so far).' : '');
      var titles = { turn: 'Ulink\u2019s turn: cases waiting on us', close: 'Ready to close', stale: 'Open but quiet for 60 days or more', act: 'Act now: waiting on us and late', needs_reply: 'Needs reply', complaints: 'Open complaints', unlinked: 'Links to check', overdue: 'Overdue in Freshdesk', closed: 'Closed cases', all: 'All cases', open: 'Open cases' };
      $('list-title').textContent = (state.insurer ? name + ': ' : '') + (titles[state.tab] || 'Cases');
      listWhat();
    });
  }
  function flags(r) {
    var td = el('td');
    if (r.attention === 'high' && r.status === 'open') td.appendChild(el('span', 'pill red', 'Act now'));
    if (r.status === 'open' && WAITING[r.waiting_on] && r.waiting_on !== 'ulink' && r.waiting_on !== 'none') td.appendChild(el('span', 'pill grey', 'Waiting: ' + WAITING[r.waiting_on].replace('the ', '')));
    else if (r.needs_reply && r.attention !== 'high') td.appendChild(el('span', 'pill amber', 'Our turn'));
    if (r.can_close && r.attention !== 'high' && !/remind/i.test(r.close_reason || '')) { var cc = el('span', 'pill green', 'Can close'); cc.title = r.close_reason || ''; td.appendChild(cc); }
    if (r.overdue) td.appendChild(el('span', 'pill red', 'Overdue'));
    var sl = (state.slaCases || {})[r.id]; if (sl) td.appendChild(el('span', 'pill ' + (sl === 'overdue' ? 'red' : 'amber'), sl === 'overdue' ? 'SLA overdue' : 'SLA due soon'));
    if (r.has_complaint) td.appendChild(el('span', 'pill red', 'Complaint'));
    if (r.conflict || r.suggestions) td.appendChild(el('span', 'pill violet', 'Link to check')); else if (r.unlinked) td.appendChild(el('span', 'pill grey', 'Not linked'));
    return td;
  }
  function listWhat() { $('list-what').textContent = state.q ? 'Search results from every case, open and closed.' : (LISTS[state.tab] || ''); }
  function listKey() { return [state.tab, state.sort, state.insurer, state.q, state.offset].join('|'); }
  function prefetch(id) {
    var c = caseCache[id];
    if (c && Date.now() - c.at < 30000) return;
    caseCache[id] = { at: Date.now(), data: c ? c.data : null };
    api('/cases/' + id).then(function (d) { caseCache[id] = { at: Date.now(), data: d }; }).catch(function () { delete caseCache[id]; });
  }
  function renderList(data) {
    state.total = data.total || 0;
    var body = clear($('rows')); body.setAttribute('data-key', listKey());
    state.order = (data.rows || []).map(function (r) { return r.id; });
    (data.rows || []).forEach(function (r, n) {
      var tr = el('tr'); tr.tabIndex = 0; tr.style.animationDelay = Math.min(n, 12) * 18 + 'ms';
      var first = (r.ticket_ids || [])[0];
      var c = el('td', 'case-cell');
      add(c, el('strong', null, r.claim_id || (first ? 'Ticket ' + first : r.case_ref)), el('span', null, r.ticket_type || r.subject || ''), r.ticket_count > 1 ? el('small', null, r.ticket_count + ' tickets in this case') : null);
      var who = el('div'); add(who, el('strong', r.member_name ? '' : 'unnamed', r.member_name || 'Name not recorded'), el('small', null, r.insurer || ''));
      var m = el('td'); add(m, add(el('div', 'member-cell'), el('span', 'avatar soft', r.member_name ? initials(r.member_name) : '?'), who));
      var st = el('td'); st.appendChild(el('span', 'pill ' + (r.status === 'closed' ? 'green' : 'teal'), r.status_label || r.status));
      var lt = el('td');
      if (r.status === 'open' && r.waiting_on === 'ulink' && r.attention_reason && r.attention !== 'low') lt.appendChild(el('div', 'latest todo ' + r.attention, r.attention_reason));
      else if (state.tab === 'close' && r.close_reason) lt.appendChild(el('div', 'latest', r.close_reason));
      else lt.appendChild(el('div', 'latest' + (r.latest ? '' : ' none'), r.latest || (r.status === 'open' ? 'Brief not written yet' : (r.subject || ''))));
      lt.title = (r.attention_reason ? r.attention_reason + '\n\n' : '') + (r.latest || '');
      add(tr, m, c, st, lt, wrote(r), flags(r));
      function open() { location.hash = '#/case/' + r.id; }
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') open(); });
      // Start loading the case while the pointer is still on the row, so it opens at once.
      tr.addEventListener('mouseenter', function () { prefetch(r.id); });
      tr.addEventListener('focus', function () { prefetch(r.id); });
      tr.addEventListener('touchstart', function () { prefetch(r.id); }, { passive: true });
      body.appendChild(tr);
    });
    // Warm up the first few cases quietly: these are the ones most likely to be opened next.
    // Only when the list itself changes, not on the one-a-minute refresh, to stay well inside the free request allowance.
    clearTimeout(warmTimer);
    var wk = listKey();
    if (wk !== warmedKey) warmTimer = setTimeout(function () { (data.rows || []).slice(0, 6).forEach(function (r, i) { setTimeout(function () { if (!state.caseId && !document.hidden) prefetch(r.id); }, i * 150); }); warmedKey = wk; }, 400);
    show($('empty'), !(data.rows || []).length);
    $('page-info').textContent = (state.total ? state.offset + 1 : 0) + ' to ' + Math.min(state.offset + PAGE, state.total) + ' of ' + state.total;
    $('prev').disabled = state.offset <= 0;
    $('next').disabled = state.offset + PAGE >= state.total;
  }
  function loadList() {
    listWhat();
    var sortable = state.tab === 'act' || state.tab === 'turn' || state.tab === 'open';
    var qs = '?tab=' + state.tab + (sortable && state.sort ? ':' + state.sort : '') + '&limit=' + PAGE + '&offset=' + state.offset;
    if (state.insurer) qs += '&insurer=' + encodeURIComponent(state.insurer);
    if (state.q) qs += '&q=' + encodeURIComponent(state.q);
    var key = listKey();
    if (listCache[key]) renderList(listCache[key]);   // show what we had, then refresh it
    else if (!$('rows').children.length || $('rows').getAttribute('data-key') !== key) {
      var body = clear($('rows')); show($('empty'), false);
      for (var i = 0; i < 8; i++) { var tr = el('tr', 'ghost'); for (var j = 0; j < 6; j++) tr.appendChild(add(el('td'), el('div', 'skeleton' + (j === 3 ? '' : ' w60')))); body.appendChild(tr); }
    }
    return api('/cases' + qs).then(function (data) {
      listCache[key] = data;
      if (key === listKey() && !state.caseId) renderList(data);
    });
  }
  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - PAGE); loadList(); });
  $('next').addEventListener('click', function () { state.offset += PAGE; loadList(); });
  $('insurer').addEventListener('change', function () { state.insurer = this.value; state.offset = 0; remember(); state.sla = state.slaAlerts = state.slaPat = null; if (state.page !== 'sla') loadAlerts().catch(function () {}); if (state.page === 'sla') { route(); loadSummary(); } else if (state.caseId) location.hash = ''; else { loadSummary(); loadList(); } });
  $('search').addEventListener('input', function () {
    var v = this.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.q = v; state.offset = 0;
      if (v) { state.tab = 'all'; renderTabs(); }
      if (state.caseId) location.hash = ''; else { loadSummary(); loadList(); }
    }, 350);
  });

  // ---------- case ----------
  function brief() { var c = state.data.chronology; return c && c.status !== 'requested' && c.overview ? c : null; }
  function guidance() { return state.data.guidance || {}; }
  function briefPending() { var c = state.data.chronology; return !c || c.status === 'requested' || (!c.overview && c.status !== 'failed'); }
  function aiHead(title) { return add(el('div', 'panel-head'), add(el('div', 'title'), el('h2', null, title), el('span', 'ai-tag', 'AI'))); }

  // Freshdesk hands over message text with the line breaks flattened into runs of spaces (or padded with them).
  // Put the breaks back so a message reads the way it was written.
  function tidy(t) {
    t = String(t || '').replace(/^\s*\*?CAUTION\*?:[^\n]{0,260}?(?:content is safe|is safe)\.?\s*/i, '').replace(/\r\n?/g, '\n').replace(/[\u00a0\u2007\u202f]/g, ' ').replace(/\u200b/g, '');
    if (t.indexOf('\n') < 0) t = t.replace(/ {6,}/g, '\n\n').replace(/ {2,5}/g, '\n');
    else t = t.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ');
    return t.replace(/\n[_\-=]{6,}\s*(?=\n|$)/g, '').replace(/\n{3,}/g, '\n\n').trim();
  }
  // Where the new part of a message ends and the quoted earlier email or legal footer begins.
  var QUOTE = [/\nOn [^\n]{5,140} wrote:/, /\n-{2,} ?Original Message ?-{2,}/i, /\nFrom:[^\n]*\n(?:Sent|Date|To):/i, /\n(?:UAM|Ulink) Claims ?:\s*\n/i,
    /\nThis (?:message|e-?mail) \(?(?:including|and) any attachments?/i, /\n(?:Disclaimer|Confidentiality notice)\b/i];
  function splitQuote(t) {
    var cut = -1;
    QUOTE.forEach(function (re) { var m = re.exec(t); if (m && m.index > 20 && (cut < 0 || m.index < cut)) cut = m.index; });
    return cut < 0 ? [t, ''] : [t.slice(0, cut).trim(), t.slice(cut).trim()];
  }
  function skeleton(box) { add(box, el('div', 'skeleton w80'), el('div', 'skeleton'), el('div', 'skeleton w60')); }

  function renderHero() {
    var d = state.data, c = d.case;
    var prim = d.tickets.filter(function (t) { return t.role === 'primary'; }).pop() || d.tickets[d.tickets.length - 1] || {};
    // Status and stage come from the ticket still being worked on, not from a voided or closed claim ticket.
    var live = d.tickets.filter(function (t) { return !t.is_final; }).sort(function (a, b) { return new Date(b.updated_at) - new Date(a.updated_at); });
    var main = prim.is_final && live.length ? Object.assign({}, live[0], { fields: prim.fields, type: prim.type }) : prim;
    var head = clear($('case-head'));
    var top = el('div', 'hero-top');
    var ov0 = (brief() && brief().overview && brief().overview.overview) || {};
    var shown = ov0.member_name || (/[A-Za-z\u1000-\u109F]{3}/.test(c.member_name || '') && !/^(claim|claims|ayas?|ulink|uam|admin|support|info|hr)\b/i.test(c.member_name) ? c.member_name : '') || c.claim_id || c.case_ref;
    add(top, el('h1', null, shown), el('span', 'pill ' + (c.status === 'closed' ? 'green' : ''), main.status || (c.status === 'closed' ? 'Closed' : 'Open')));
    if (c.has_complaint) top.appendChild(el('span', 'pill red', 'Complaint'));
    if (main.overdue) top.appendChild(el('span', 'pill red', 'Overdue in Freshdesk'));
    if (main.ticket_id) {
      var quick = el('span', 'hero-actions');
      quick.appendChild(btn('Copy ticket no.', 'btn tiny glass', function () { copy(String(main.ticket_id), 'Ticket ' + main.ticket_id + ' copied.'); }));
      if (main.web_url && /^https:\/\/[a-z0-9-]+\.freshdesk\.com\//.test(main.web_url)) { var fd = el('a', 'btn tiny glass', 'Open in Freshdesk \u2197'); fd.href = main.web_url; fd.target = '_blank'; fd.rel = 'noopener noreferrer'; quick.appendChild(fd); }
      top.appendChild(quick);
    }
    head.appendChild(top);
    head.appendChild(el('div', 'sub', [c.insurer, c.claim_id ? 'Claim ' + c.claim_id : null, main.type, d.tickets.length + (d.tickets.length === 1 ? ' ticket' : ' tickets'), 'opened ' + fmt(c.opened_at)].filter(Boolean).join('  ·  ')));
    var ov = (brief() && brief().overview && brief().overview.overview) || {};
    var att = ov.attention || {};
    if (c.status !== 'closed' && (att.level === 'high' || att.level === 'medium') && att.reason) {
      head.appendChild(el('div', 'attention ' + att.level, (att.level === 'high' ? 'Act now: ' : 'To do: ') + att.reason));
    }
    var rc = ov.ready_to_close || {};
    if (c.status !== 'closed' && rc.ready && rc.reason) {
      // Agreed with the claims team on 21 Dec 2026: three reminders without a reply is not a reason to close a ticket.
      // The claim is still assessed in IAS with the documents in hand, and the ticket closes only after that.
      if (/remind/i.test(rc.reason)) {
        head.appendChild(el('div', 'attention ok', 'Third reminder sent and no reply. Proceed with claim assessment in IAS with the documents available. Close the ticket only after the claim is paid or rejected in IAS.'));
      } else {
        var okLine = el('div', 'attention ok', 'Can be closed in Freshdesk: ' + rc.reason);
        if (state.me && state.me.sending && main.ticket_id && !main.is_final) okLine.appendChild(btn('Close ticket ' + main.ticket_id + ' now', 'btn tiny glass close-now', function () { closeNow(main.ticket_id, this); }));
        head.appendChild(okLine);
      }
    }
    var facts = (ov.key_facts || []).filter(function (f) { return f && f.label && f.value; }).slice(0, 6).map(function (f) { return [f.label, f.value]; });
    if (!facts.length) {
      var fl = main.fields || {};
      FACTS.forEach(function (f) { var v = String(fl[f[0]] == null ? '' : fl[f[0]]).trim(); if (v && !/^[-0.\s]*$/.test(v)) facts.push([f[1], /^\d{4}-\d{2}-\d{2}/.test(v) ? fmt(v).split(',')[0] : v]); });
    }
    if (facts.length) {
      var strip = el('div', 'facts');
      facts.forEach(function (f) { strip.appendChild(add(el('div', 'fact'), el('span', null, f[0]), el('strong', null, f[1]))); });
      head.appendChild(strip);
    }
    var idx = -1;
    STAGES.forEach(function (s, i) { if (s[0] === main.stage) idx = i; });
    // A complaint or NOC ticket has no stage of its own: show how far the claim itself has got.
    if (idx < 0 && !prim.is_final) STAGES.forEach(function (s, i) { if (s[0] === prim.stage) idx = i; });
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
      if (state.data.chronology && state.data.chronology.status === 'failed') box.appendChild(el('p', 'muted', 'The assistant could not write a brief for this case yet. The history below is always complete. Press Refresh to try again.'));
      else { box.appendChild(el('p', 'muted small', 'The assistant is reading this case. This usually takes under a minute.')); skeleton(box); }
      return;
    }
    if (state.data.chronology && state.data.chronology.status === 'failed') box.appendChild(el('p', 'stale-note', 'This brief may be out of date: the assistant could not re-read the case after its latest message. The history below is complete.'));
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

  // ---------- replying and changing status from the CMS (only when switched on) ----------
  function liveTicket() {
    var open = state.data.tickets.filter(function (t) { return !t.is_final; }).sort(function (a, b) { return new Date(b.updated_at) - new Date(a.updated_at); });
    return open[0] || state.data.tickets[state.data.tickets.length - 1] || null;
  }
  function closeNow(ticket, button) {
    if (button.getAttribute('data-sure') !== '1') { button.setAttribute('data-sure', '1'); button.textContent = 'Click again to close ticket ' + ticket + ' in Freshdesk'; return; }
    button.disabled = true;
    api('/tickets/' + ticket + '/compose').then(function (c) {
      if (!c || !c.allowed) { toast((c && c.error) || 'Closing from the CMS is not switched on for this ticket.'); return; }
      return api('/tickets/' + ticket + '/status', { method: 'POST', body: { status: c.closed_status } }).then(function (r) {
        if (r && !r.ok && r.missing && r.missing.length) { closeBlocked(r, ticket, button.parentNode, c.closed_status); return; }
        toast(r && r.ok ? 'Ticket ' + ticket + ' closed in Freshdesk. The case updates within a few minutes.' : ((r && r.error) || 'Freshdesk did not accept the change.'));
      });
    }).catch(function (e) { if (e.message !== 'signed out') toast('Could not reach Freshdesk. Nothing was changed.'); }).then(function () { button.disabled = false; button.removeAttribute('data-sure'); button.textContent = 'Close ticket ' + ticket + ' now'; });
  }
  // The CMS drafts replies and never sends them (decision of 22 Dec 2026). The agent copies the text into Freshdesk.
  // What the agent typed is kept while the page is open, so a refresh of the case does not lose it.
  var drafts = {};
  function draftTicket() {
    var open = state.data.tickets.filter(function (t) { return !t.is_final && t.web_url && /^https:\/\/[a-z0-9-]+\.freshdesk\.com\//.test(t.web_url) && !/^P\.Portal/.test(t.type || ''); });
    return open.sort(function (a, b) { return (b.needs_reply ? 1 : 0) - (a.needs_reply ? 1 : 0) || new Date(b.latest_incoming_at || b.updated_at) - new Date(a.latest_incoming_at || a.updated_at); })[0] || null;
  }
  function renderReply(open) {
    var box = $('reply-card'), r = (guidance().suggested_replies || [])[0], id = state.caseId, t = draftTicket(), typed = drafts[id], has = !!(r && r.body);
    show(box, has || typed != null || (!!t && c0().status !== 'closed'));
    clear(box);
    if (!has && typed == null && open !== true) { add(box, el('h2', null, 'Reply'), add(el('div', 'row'), btn('Write a draft', 'btn tiny', function () { renderReply(true); }))); return; }
    add(box, has ? aiHead('Draft reply') : el('h2', null, 'Draft reply'));
    if (has && r.subject) box.appendChild(el('strong', null, r.subject));
    var body = el('textarea', 'compose-body'); body.rows = 9; body.setAttribute('aria-label', 'Draft reply');
    body.value = typed != null ? typed : has ? r.body : 'Dear Valued Customer,\n\n';
    body.addEventListener('input', function () { drafts[id] = body.value; });
    var row = el('div', 'row'), ready = function () { if (body.value.trim().length > 25) return true; toast('Write the draft first.'); return false; };
    if (t) row.appendChild(btn('Copy and open ticket ' + t.ticket_id, 'btn primary tiny', function () { if (!ready()) return; copy(body.value, 'Draft copied. Paste it into the reply box in Freshdesk, check it, then send.'); window.open(t.web_url, '_blank', 'noopener'); }));
    row.appendChild(btn('Copy draft', t ? 'btn tiny' : 'btn primary tiny', function () { if (ready()) copy(body.value, 'Draft copied. Paste it into the reply box in Freshdesk, check it, then send.'); }));
    if (has) row.appendChild(btn('Undo my changes', 'btn tiny', function () { delete drafts[id]; renderReply(); }));
    add(box, body, row, el('p', 'muted small', 'The CMS does not send emails. Check the draft, then send it from Freshdesk.'));
    if (open === true) { body.focus(); try { body.setSelectionRange(body.value.length, body.value.length); } catch (e) { /* optional */ } }
  }

  function kind(e) { return e.type === 'note' ? 'notes' : 'email'; }
  function label(e) { return { ticket_created: 'Ticket opened', email_in: 'Email received', email_out: 'Email sent by Ulink', note: 'Internal note' }[e.type] || e.type; }
  function eventNode(e) {
    var item = el('div', 'event ' + (e.direction || ''));
    item.id = 'ev-' + e.id;
    add(item, add(el('div', 'event-head'), el('strong', null, label(e)), el('span', 'muted small', fmt(e.at)), el('span', 'pill grey', 'Ticket ' + e.ticket_id)));
    if (e.title && e.type === 'ticket_created') item.appendChild(el('div', 'event-title', e.title));
    var wrap = el('div', 'event-body'), main = el('div', 'event-text'), rest = el('details', 'quoted'), restText = el('div', 'event-text');
    add(rest, el('summary', null, 'Earlier message and footer'), restText);
    add(wrap, main, rest);
    function fill() {
      var parts = splitQuote(tidy(e.body));
      main.textContent = parts[0] + (e.long && !e.full && !parts[1] ? ' …' : '');
      restText.textContent = parts[1] + (e.long && !e.full && parts[1] ? ' …' : '');
      show(rest, !!parts[1]);
      return parts[0];
    }
    if (e.body) {
      var first = fill();
      item.appendChild(wrap);
      var tall = first.length > 520 || first.split('\n').length > 8;
      if (tall) wrap.classList.add('clamp');
      function loadFull() {
        if (!e.long || e.full) return;
        e.full = true;
        api('/events/' + e.id).then(function (full) { if (full && full.body) { e.body = full.body; fill(); } }).catch(function () { e.full = false; });
      }
      if (tall || (e.long && !splitQuote(tidy(e.body))[1])) {
        var more = btn('Show all', 'linklike', function () {
          var open = !wrap.classList.contains('clamp');
          wrap.classList.toggle('clamp', open && tall);
          more.textContent = open ? 'Show all' : 'Show less';
          if (!open) loadFull();
        });
        item.appendChild(more);
      }
      rest.addEventListener('toggle', function () { if (rest.open) loadFull(); });
    }
    if (e.attachments && e.attachments.length) {
      var ul = el('div', 'files');
      e.attachments.forEach(function (x, i) { ul.appendChild(fileLink(e, x, i)); });
      item.appendChild(ul);
    }
    return item;
  }
  function size(n) { n = Number(n); if (!n) return ''; return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  // A file that reached Freshdesk with nothing in it sometimes exists whole elsewhere in the same case: in another
  // copy of the same email, or in a message where someone attached it again. Find that copy so it can be opened.
  function otherCopy(e, x) {
    var events = (state.data && state.data.events) || [], t0 = new Date(e.at).getTime(), best = null;
    if (!x.name) return null;
    events.forEach(function (o) {
      if (o.id === e.id || !Array.isArray(o.attachments)) return;
      o.attachments.forEach(function (y, j) {
        if (y.name !== x.name || !(Number(y.size) > 0)) return;
        var gap = Math.abs(new Date(o.at).getTime() - t0);
        var same = o.direction === 'incoming' && gap <= 600000; // another copy of the very same email
        if (!best || (same && !best.same) || (same === best.same && gap < best.gap)) best = { ev: o, index: j, file: y, gap: gap, same: same };
      });
    });
    return best;
  }
  function fileLink(e, x, i, plain) {
    // Freshdesk holds some files with nothing in them. Say so here instead of letting a click end in a browser error.
    if (x.size === 0 || x.size === '0') {
      var twin = otherCopy(e, x);
      if (twin) {
        var t = el('a', 'file twin', x.name || 'file');
        t.href = '/api/events/' + encodeURIComponent(twin.ev.id) + '/files/' + twin.index; t.target = '_blank'; t.rel = 'noopener noreferrer';
        var from = twin.same ? 'another copy of this email' : ((twin.ev.direction === 'incoming' ? 'the message from ' : 'the team\u2019s message of ') + new Date(twin.ev.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }));
        t.appendChild(el('span', 'file-note', 'opens from ' + from));
        t.title = 'This copy reached Freshdesk empty (0 KB). A file with the same name' + (size(twin.file.size) ? ' (' + size(twin.file.size) + ')' : '') + ' is attached to ' + from + ' in this case, and this opens that one.' + (twin.same ? '' : ' It may be a later version.');
        return t;
      }
      var dead = el('span', 'file empty', x.name || 'file');
      dead.appendChild(el('span', 'file-note', 'empty in Freshdesk'));
      dead.title = 'This email reached Freshdesk with this attachment empty (0 KB), and no other copy of the file is in this case. The original is in the mailbox the sender wrote to; otherwise ask the sender to send it again.';
      return dead;
    }
    var a = el('a', 'file', x.name || 'file');
    a.href = '/api/events/' + encodeURIComponent(e.id) + '/files/' + i; a.target = '_blank'; a.rel = 'noopener noreferrer';
    if (!plain && size(x.size)) a.appendChild(el('span', 'file-note', size(x.size)));
    a.title = 'Open this file' + (size(x.size) ? ' (' + size(x.size) + ')' : '');
    return a;
  }
  function jumpTo(prefix) {
    var ev = state.data.events.filter(function (e) { return 'e_' + String(e.id).slice(0, 8) === prefix; })[0];
    if (!ev) { toast('That entry is no longer in this case.'); return; }
    state.view = 'all'; renderHistory();
    var node = $('ev-' + ev.id);
    if (node) { node.scrollIntoView({ block: 'center' }); node.classList.add('flash'); }
  }
  function c0() { return state.data.case || {}; }
  function renderHistory() {
    var d = state.data, nav = clear($('filters')), box = clear($('timeline'));
    VIEWS.forEach(function (v) {
      var nFiles = d.events.reduce(function (t, e) { return t + ((e.attachments || []).length); }, 0);
      if (v[0] === 'files' && !nFiles) return;
      var n = v[0] === 'summary' ? '' : ' (' + (v[0] === 'all' ? d.events.length : v[0] === 'files' ? nFiles : d.events.filter(function (e) { return kind(e) === v[0]; }).length) + ')';
      var b = btn(v[1] + n, ' ', function () { state.view = v[0]; renderHistory(); });
      if (state.view === v[0]) b.setAttribute('aria-current', 'true');
      nav.appendChild(b);
    });
    if (state.view === 'summary') {
      var b = brief(), lines = b ? (b.chronology || []).slice() : [];
      if (b) {
        // Every email must appear in the story. Any email the assistant folded into another step, or has not read yet, is added as its own plain line.
        // A line may cite several emails ("e_1,e_2") when they are true repeats, so split the source.
        var seen = {};
        lines.forEach(function (l) { srcIds(l.source).forEach(function (id) { seen[id] = true; }); });
        d.events.forEach(function (e) {
          var src = 'e_' + String(e.id).slice(0, 8);
          if (e.type === 'note' || seen[src]) return;
          var first = tidy(e.body || '').split('\n').filter(function (x) { return x.trim().length > 12 && !/^\[cid:/i.test(x.trim()) && !/^(dear|hi|hello|mingalar|good (morning|afternoon|evening))\b/i.test(x.trim()); })[0] || ((e.attachments || []).length ? 'picture or file only (' + e.attachments.length + ' attached)' : (e.title || ''));
          lines.push({ at: e.at, source: src, ticket: e.ticket_id, actor: e.type === 'email_out' ? 'ulink' : null, text: label(e) + (first ? ': ' + first.trim().slice(0, 170) + (first.trim().length > 170 ? '\u2026' : '') : ''), raw: true });
        });
        lines.sort(function (x, y) { return new Date(y.at) - new Date(x.at); });
      }
      if (!b) { if (briefPending()) skeleton(box); else box.appendChild(el('p', 'muted', 'No summary yet. Open Everything to read the original messages.')); return; }
      if (!lines.length) { box.appendChild(el('p', 'muted', 'Nothing to summarise yet.')); return; }
      var hasKey = lines.some(function (l) { return l.key; }) && lines.length > 5;
      if (hasKey) {
        var tog = el('div', 'row story-tools');
        add(tog, btn(state.keyOnly ? 'Show every step' : 'Show key moments only', 'btn tiny', function () { state.keyOnly = !state.keyOnly; renderHistory(); }),
          el('span', 'muted small', state.keyOnly ? 'Showing the turning points.' : lines.length + ' steps, newest first.'));
        box.appendChild(tog);
      }
      var shown = hasKey && state.keyOnly ? lines.filter(function (l) { return l.key; }) : lines;
      var many = d.tickets.length > 1;
      var pay = paymentLine();
      if (pay) box.appendChild(el('div', 'pay-line', pay));
      var byPrefix = {};
      d.events.forEach(function (e) { byPrefix['e_' + String(e.id).slice(0, 8)] = e; });
      var stages = stageOfLines(shown);
      shown.forEach(function (l, i) {
        // Newest first, so a stage heading sits above the newest line of that stage and covers everything down to the next heading.
        if (stages[i] && stages[i] !== stages[i - 1] && !state.keyOnly) box.appendChild(el('div', 'stage-divider', STAGE_NAME[stages[i]]));
        var row = el('div', 'line' + (l.key ? ' key' : '') + (l.raw ? ' raw' : '') + (l.source === 'status_change' ? ' status-line' : '')), right = el('div'), meta = el('div', 'line-meta');
        if (ACTOR[l.actor]) meta.appendChild(el('span', 'actor ' + l.actor, ACTOR[l.actor]));
        var ids = srcIds(l.source), first = byPrefix[ids[0]];
        if (first && DIRECTION[first.type]) meta.appendChild(el('span', 'check dir', DIRECTION[first.type] + (ids.length > 1 ? ' \u00d7' + ids.length : '')));
        if (l.source === 'status_change') meta.appendChild(el('span', 'check dir', 'Status change'));
        if (many && l.ticket) meta.appendChild(el('span', 'check', 'Ticket ' + l.ticket));
        if (l.raw) { var rw = el('span', 'check', 'Original wording'); rw.title = 'The assistant did not write a separate step for this email, so its opening line is shown as it was written.'; meta.appendChild(rw); }
        ids.forEach(function (id, k) { if (/^e_/.test(id)) meta.appendChild(btn(ids.length > 1 ? 'See original ' + (k + 1) : 'See original', 'linklike', function () { jumpTo(id); })); });
        add(right, el('div', 'line-text', l.text), meta);
        add(row, el('div', 'when', fmt(l.at)), right);
        box.appendChild(row);
        // A quiet stretch is information too: show it instead of leaving the agent to work it out from the dates.
        var next = shown[i + 1];
        if (next && !state.keyOnly) {
          var days = Math.floor((new Date(l.at) - new Date(next.at)) / 86400000);
          if (days >= 3) box.appendChild(el('div', 'gap', days + ' days with nothing recorded'));
        }
      });
      if (c0().status !== 'closed' && lines[0]) {
        var idle = Math.floor((Date.now() - new Date(lines[0].at)) / 86400000);
        if (idle >= 3) box.insertBefore(el('div', 'gap now', idle + ' days since the last recorded step'), box.querySelector('.line'));
      }
      return;
    }
    if (state.view === 'files') {
      d.events.forEach(function (e) {
        (e.attachments || []).forEach(function (x, i) {
          var row = el('div', 'doc'), left = el('div');
          add(left, fileLink(e, x, i, true), el('div', 'note', [label(e), fmt(e.at), 'Ticket ' + e.ticket_id, size(x.size)].filter(Boolean).join(' · ')));
          add(row, left);
          box.appendChild(row);
        });
      });
      box.appendChild(el('p', 'muted small', 'Files open from Freshdesk in a new tab. Each opening is recorded.'));
      return;
    }
    var find = (state.find || '').toLowerCase();
    var list = d.events.filter(function (e) { return (state.view === 'all' || kind(e) === state.view) && (!find || ((e.body || '') + ' ' + (e.title || '') + ' ' + e.ticket_id).toLowerCase().indexOf(find) >= 0); });
    if (d.events.length > 6) {
      var f = el('input', 'find'); f.type = 'search'; f.placeholder = 'Find a word in these messages'; f.value = state.find || ''; f.setAttribute('aria-label', 'Find in history');
      f.addEventListener('input', function () { state.find = f.value.trim(); var pos = f.selectionStart; renderHistory(); var n = document.querySelector('#timeline .find'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } });
      box.appendChild(f);
    }
    if (!list.length) box.appendChild(el('p', 'muted', find ? 'No message contains that.' : 'Nothing here yet.'));
    list.forEach(function (e) { box.appendChild(eventNode(e)); });
  }

  function renderTickets() {
    var d = state.data, box = clear($('tickets'));
    d.tickets.forEach(function (t) {
      var card = el('div', 'ticket'), top = el('div');
      add(top, el('strong', null, 'Ticket ' + t.ticket_id + '  '), el('span', 'pill', ROLE[t.role] || t.role), el('span', 'pill ' + (t.is_final ? 'green' : 'grey'), t.status || ''));
      if (t.needs_reply) top.appendChild(el('span', 'pill amber', 'Needs reply'));
      var lc = t.link_checks || {};
      var why = t.link_reason === 'manual' ? 'Linked by a person'
        : t.link_reason === 'own case' ? (lc.layer || (d.tickets.length > 1 ? 'First ticket of this case' : (t.role === 'primary' ? '' : 'Not linked to a claim yet')))
        : plain((lc.layer || 'Linked automatically') + ': ' + (t.link_reason || ''));
      add(card, top, el('div', 'small', t.subject || ''), el('div', 'muted small', 'Opened ' + fmt(t.created_at) + (t.type ? ' \u00B7 ' + t.type : '') + (t.priority ? ' \u00B7 ' + t.priority + ' priority' : '')));
      if ((t.tags || []).length) { var tg = el('div', 'tag-list'); t.tags.forEach(function (x) { tg.appendChild(el('span', 'tag', x)); }); card.appendChild(tg); }
      if (why || lc.checks) {
        var det = el('details', 'why-fold'); det.appendChild(el('summary', null, t.link_reason === 'manual' ? 'Linked by a person' : (why && why.length < 40 ? why : 'Why it is in this case')));
        if (why && why.length >= 40) det.appendChild(el('div', 'why-link', why));
        if (lc.checks) det.appendChild(checks(lc.checks));
        if (det.children.length > 1) card.appendChild(det); else card.appendChild(el('div', 'why-link', why));
      }
      var actions = el('div', 'ticket-actions');
      if (t.web_url && /^https:\/\/[a-z0-9-]+\.freshdesk\.com\//.test(t.web_url)) {
        var a = el('a', null, 'Open in Freshdesk'); a.href = t.web_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        actions.appendChild(a);
      }
      if (t.needs_reply) actions.appendChild(btn('Mark handled', 'btn tiny', function () { act(api('/tickets/' + t.ticket_id + '/handled', { method: 'POST' }), 'Marked as handled.'); }));
      if (state.me && state.me.role === 'admin') newConfig().then(function (cfg) {
        if ((cfg.tests || []).indexOf(t.ticket_id) < 0) return;
        top.appendChild(el('span', 'pill amber', 'Test ticket'));
        actions.appendChild(btn('Delete test ticket', 'btn tiny danger', function () {
          var b = this; if (!window.confirm('Delete test ticket ' + t.ticket_id + ' from Freshdesk and from the CMS?')) return;
          b.disabled = true;
          api('/tickets/' + t.ticket_id + '/delete-test', { method: 'POST' }).then(function (r) {
            b.disabled = false;
            if (!r || r.ok === false) { toast((r && r.error) || 'Freshdesk did not delete the ticket.'); return; }
            cfg.tests = cfg.tests.filter(function (x) { return x !== t.ticket_id; }); listCache = {}; delete caseCache[state.caseId];
            toast('Test ticket ' + t.ticket_id + ' deleted.');
            if (d.tickets.length > 1) loadCase(state.caseId); else location.hash = '';
          }).catch(function (e) { b.disabled = false; if (e.message !== 'signed out') toast('Not deleted. Check the connection and try again.'); });
        }));
      });
      if (state.me && state.me.updates) actions.appendChild(btn('Update ticket', 'btn tiny primary', function () { openUpdate(t); }));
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

  // ---------- update a ticket: status, priority, type, tags and fields ----------
  var newCfg = null;
  function newConfig() { if (!newCfg) newCfg = api('/new-ticket').catch(function () { newCfg = null; return { tests: [] }; }); return newCfg; }
  var PRIORITY = [[1, 'Low'], [2, 'Medium'], [3, 'High'], [4, 'Urgent']];
  var EDIT_FIELDS = [['cf_claim_number', 'Claim number', 'text'], ['cf_policy_number', 'Policy number', 'text'], ['cf_claim_submitted_date', 'Claim submitted date', 'date'], ['cf_treatment_date', 'Treatment date', 'date'],
    ['cf_claim_amount', 'Claim amount (MMK)', 'number'], ['cf_no_of_documents', 'No. of documents', 'number'], ['cf_console_barcode', 'Console barcode', 'text'], ['cf_dental_or_vision', 'Dental or vision', 'choice'], ['cf_case_uploaded_by', 'Case uploaded by', 'choice'], ['cf_member_name', 'Member name', 'text'], ['cf_claimant_name', 'Claimant name', 'text'], ['cf_company_name', 'Company name', 'text'], ['cf_log_amount', 'LOG amount', 'text'], ['cf_transfer_date', 'Payment (transfer) date', 'date']];
  function openUpdate(t, toStatus) {
    var dlg = $('update-dialog'), body = clear($('update-body')), save = $('update-save'), err = $('update-error');
    $('update-title').textContent = 'Update ticket ' + t.ticket_id; $('update-what').textContent = t.subject || '';
    show(err, false); save.disabled = true; skeleton(body);
    $('update-form').onsubmit = function (ev) { ev.preventDefault(); };
    if (!dlg.open) dlg.showModal();
    var token = openUpdate.token = {};
    var fail = function (m) { err.textContent = m; show(err, true); };
    api('/tickets/' + t.ticket_id + '/edit').then(function (d) {
      if (openUpdate.token !== token) return;
      clear(body);
      if (!d || d.ok === false) { fail((d && d.error) || 'Could not read this ticket from Freshdesk.'); return; }
      var grid = el('div', 'sheet-grid'), inputs = {};
      var pick = function (label, list, now, nowLabel) {
        var lab = el('label', null, label), sel = el('select');
        if (!list.some(function (o) { return String(o[0]) === String(now); })) sel.appendChild(new Option(nowLabel || 'Not set', ''));
        list.forEach(function (o) { sel.appendChild(new Option(o[1], o[0])); });
        sel.value = list.some(function (o) { return String(o[0]) === String(now); }) ? String(now) : ''; sel.setAttribute('data-was', sel.value);
        lab.appendChild(sel); grid.appendChild(lab); return sel;
      };
      var status = pick('Status', d.statuses.map(function (x) { return [x.code, x.label]; }), d.status, t.status);
      var priority = pick('Priority', PRIORITY, d.priority);
      var type = d.types.length ? pick('Type', d.types.map(function (x) { return [x, x]; }), d.type, d.type || 'No type') : null;

      // Tags: the ones on the ticket can be taken off, and others added.
      var tags = d.tags.slice(), wrap = el('div', 'wide tag-edit'), chips = el('div', 'tag-list'), line = el('div', 'inline'), inp = el('input'), opts = el('datalist');
      inp.type = 'text'; inp.maxLength = 32; inp.id = 'update-tag'; inp.placeholder = 'Type a tag, or pick one'; inp.setAttribute('list', 'update-tags'); opts.id = 'update-tags';
      d.known_tags.forEach(function (x) { opts.appendChild(new Option(x, x)); });
      var same = function (a, b) { return a.toLowerCase() === b.toLowerCase(); };
      var draw = function () {
        clear(chips);
        if (!tags.length) chips.appendChild(el('span', 'muted small', 'No tags'));
        tags.forEach(function (x) {
          var c = el('span', 'tag' + (d.tags.some(function (y) { return same(x, y); }) ? '' : ' fresh'), x), b = btn('\u00D7', 'tag-off', function () { tags = tags.filter(function (y) { return y !== x; }); draw(); });
          b.setAttribute('aria-label', 'Take off the tag ' + x); c.appendChild(b); chips.appendChild(c);
        });
      };
      var addTag = function () {
        var v = inp.value.replace(/\s+/g, ' ').trim(); if (!v) return true;
        if (v.length < 2 || /[,;<>"]/.test(v)) { fail('A tag is 2 to 32 characters, without commas or quotation marks.'); return false; }
        if (!tags.some(function (y) { return same(v, y); })) tags.push(d.tags.concat(d.known_tags).filter(function (y) { return same(v, y); })[0] || v);
        inp.value = ''; show(err, false); draw(); return true;
      };
      inp.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); addTag(); } });
      var tl = el('label', null, 'Tags'); tl.htmlFor = 'update-tag';
      add(line, inp, btn('Add tag', 'btn', addTag)); add(wrap, tl, chips, line, opts, el('small', 'muted', 'Freshdesk sets the reminder and Case Closed tags by itself. Taking one off can change which reminders the member gets.'));
      grid.appendChild(wrap); draw();

      var needed = d.required || [];
      EDIT_FIELDS.forEach(function (f) {
        if (!(f[0] in d.fields)) return;
        var lab = el('label', null, f[1]), was = d.fields[f[0]] == null ? '' : String(d.fields[f[0]]), i;
        if (f[2] === 'choice') { i = el('select'); var list = ((d.choices || {})[f[0]] || (f[0] === 'cf_dental_or_vision' ? ['None', 'Dental Claim', 'Vision Claim'] : [])).slice(); if (was && list.indexOf(was) < 0) list.unshift(was); [''].concat(list).forEach(function (o) { i.appendChild(new Option(o || 'Not set', o)); }); }
        else { i = el('input'); i.type = f[2]; if (f[2] === 'text') i.maxLength = { cf_company_name: 200, cf_member_name: 100, cf_claimant_name: 100, cf_log_amount: 40 }[f[0]] || 60; if (f[2] === 'number') { i.min = 0; i.step = f[0] === 'cf_claim_amount' ? 'any' : 1; } }
        if (f[2] === 'date') was = was.slice(0, 10);
        i.value = was; i.setAttribute('data-was', i.value); inputs[f[0]] = i; if (needed.indexOf(f[0]) >= 0) lab.setAttribute('data-needed', '1'); lab.appendChild(i); grid.appendChild(lab);
      });
      // Closing: point at what Freshdesk still wants, before anything is sent.
      var closing = function () { return String(status.value) === String(d.closed_status); };
      var missing = function () { return EDIT_FIELDS.filter(function (f) { return needed.indexOf(f[0]) >= 0 && inputs[f[0]] && !inputs[f[0]].value.trim(); }); };
      var mark = function () { grid.querySelectorAll('[data-needed]').forEach(function (l) { l.classList.toggle('needed', closing() && !l.lastChild.value.trim()); }); };
      if (toStatus != null) status.value = String(toStatus);
      grid.addEventListener('input', mark); status.addEventListener('change', mark); mark();
      body.appendChild(grid); save.disabled = false; status.focus();

      $('update-form').onsubmit = function (ev) {
        ev.preventDefault(); if (save.disabled || !addTag()) return;
        var out = {}, moved = function (i) { return i && i.value !== i.getAttribute('data-was'); }, emptied = null;
        if (moved(status) && status.value) out.status = Number(status.value);
        if (moved(priority) && priority.value) out.priority = Number(priority.value);
        if (moved(type) && type.value) out.type = type.value;
        var plus = tags.filter(function (x) { return !d.tags.some(function (y) { return same(x, y); }); }), minus = d.tags.filter(function (x) { return !tags.some(function (y) { return same(x, y); }); });
        if (plus.length) out.add_tags = plus; if (minus.length) out.remove_tags = minus;
        EDIT_FIELDS.forEach(function (f) { var i = inputs[f[0]]; if (!moved(i)) return; if (!i.value) { emptied = f[1]; return; } (out.fields = out.fields || {})[f[0]] = i.value; });
        if (emptied) return fail(emptied + ' cannot be emptied from here. Put a value back, or empty it in Freshdesk.');
        if (!Object.keys(out).length) return fail('Nothing has been changed yet.');
        if (out.status && closing()) {
          var gaps = missing().map(function (f) { return f[1]; }).concat(d.required_elsewhere || []);
          if (gaps.length) return fail('To close this ticket, Freshdesk also needs: ' + gaps.join(', ') + '.' + ((d.required_elsewhere || []).length ? ' Fill in ' + d.required_elsewhere.join(', ') + ' in Freshdesk.' : ''));
        }
        var label = status.options[status.selectedIndex] ? status.options[status.selectedIndex].text : '';
        if (out.status && !window.confirm('Change ticket ' + t.ticket_id + ' to \u201C' + label + '\u201D?\n\nThe CMS sends no email, but Freshdesk\u2019s own rules may email the member when a status changes.')) return;
        save.disabled = true; show(err, false);
        api('/tickets/' + t.ticket_id + '/update', { method: 'POST', body: out }).then(function (r) {
          save.disabled = false;
          if (!r || r.ok === false) { fail((r && r.error) || 'Freshdesk did not accept the change.'); return; }
          dlg.close(); listCache = {}; toast('Ticket ' + t.ticket_id + ' updated in Freshdesk.');
          // Show the change at once; the next sync brings the ticket in full.
          if (out.status) t.status = label; if (out.type) t.type = out.type; if (r.tags) t.tags = r.tags; if (out.priority) t.priority = r.changes.priority;
          var id = state.caseId; if (state.data) renderTickets();
          setTimeout(function () { if (state.caseId === id && !dlg.open) { delete caseCache[id]; loadCase(id); } }, 125000);
        }).catch(function (e) { save.disabled = false; if (e.message !== 'signed out') fail((e.status === 400 && e.data && e.data.error) || 'Not saved. Check the connection and try again.'); });
      };
    }).catch(function (e) { if (e.message !== 'signed out' && openUpdate.token === token) { clear(body); fail('Could not read this ticket from Freshdesk. Try again in a minute.'); } });
  }
  $('update-cancel').addEventListener('click', function () { $('update-dialog').close(); });

  function plain(s) {
    return String(s || '').replace(/Matched automatically: (Confirmed by the AI check|AI match[^:]*):/, function (m, a) { return /AI match/.test(a) ? a + ':' : 'AI match:'; })
      .replace(/\b(the )?candidate c\d\b/gi, 'this case').replace(/\bc\d\b(?= (share|is|has|for))/g, 'this case');
  }
  function realName(n) { return /[A-Za-z\u1000-\u109F]{3}/.test(n || '') && !/^(claim|claims|ayas?|ulink|uam|admin|support|info|hr)\b/i.test(n) ? n : ''; }
  function checks(c) {
    var box = el('div');
    var mem = { match: ['ok', 'Member matches'], mismatch: ['bad', 'Member differs'] }[c.member];
    var cl = { agree: ['ok', 'Claim numbers agree'], differ: ['bad', 'Claim numbers differ'] }[c.claim_numbers];
    if (mem) box.appendChild(el('span', 'check ' + mem[0], mem[1]));
    if (cl) box.appendChild(el('span', 'check ' + cl[0], cl[1]));
    if (c.days_apart > 30) box.appendChild(el('span', 'check', c.days_apart + ' days apart'));
    return box;
  }
  function aiLine(s) {
    if (!s.ai_verdict) return el('div', 'muted small', 'The AI check has not looked at this yet.');
    var pct = s.ai_confidence != null ? ' (' + Math.round(s.ai_confidence * 100) + '% sure)' : '';
    var head = s.ai_verdict === 'match' ? 'AI check: likely the same case' + pct : s.ai_verdict === 'no_match' ? 'AI check: probably not this case' : 'AI check: not sure';
    return el('div', 'ai-line', head + (s.ai_reason ? '. ' + plain(s.ai_reason) : ''));
  }
  function suggestion(s, title, sub, acceptLabel, afterAccept, openCase) {
    var card = el('div', 'sugg');
    add(card, el('strong', null, title), el('div', 'muted small', sub));
    var ul = el('ul'), seenSig = {};
    (s.signals || []).forEach(function (x) {
      var key = String(x).replace(/\s*\(.*$/, '');           // the same identifier found in several places is one piece of evidence
      if (seenSig[key] || Object.keys(seenSig).length >= 3) return;
      seenSig[key] = true; ul.appendChild(el('li', null, key));
    });
    add(card, ul, checks(s.checks || {}), aiLine(s));
    var decide = function (what, msg, after) { return function () { act(api('/suggestions/' + s.id + '/' + what, { method: 'POST' }), msg, after); }; };
    add(card, add(el('div', 'row'),
      btn(acceptLabel, 'btn primary tiny', decide('accept', 'Linked.', afterAccept)),
      btn('Not related', 'btn tiny', decide('reject', 'Removed. It will not be suggested again.')),
      openCase ? btn('Open it', 'btn tiny', function () { location.hash = '#/case/' + openCase; }) : null));
    return card;
  }
  function renderLinks() {
    var d = state.data, box = $('link-card'), out = d.suggest_out || [], inn = d.suggest_in || [];
    show(box, out.length + inn.length > 0);
    if (!out.length && !inn.length) return;
    clear(box);
    add(box, add(el('div', 'panel-head'), el('h2', null, 'Links to check'), el('span', 'pill violet', out.length + inn.length)));
    box.appendChild(el('p', 'muted small', 'Not certain enough to link automatically. Confirm or dismiss each one.'));
    out.forEach(function (s) {
      box.appendChild(suggestion(s, 'Ticket ' + s.ticket_id + ' may belong to ' + (realName(s.member_name) || (s.claim_id ? 'claim ' + s.claim_id : s.case_ref)),
        [s.claim_id ? 'Claim ' + s.claim_id : s.case_ref, s.ticket_type, s.status_label, 'opened ' + fmt(s.opened_at)].filter(Boolean).join(' · '),
        'Link to that case', function () { delete caseCache[state.caseId]; location.hash = '#/case/' + s.case_id; }, s.case_id));
    });
    inn.forEach(function (s) {
      box.appendChild(suggestion(s, 'Ticket ' + s.ticket_id + ' (' + (ROLE[s.role] || s.role) + ') may belong here',
        [s.type, s.status, 'opened ' + fmt(s.created_at)].filter(Boolean).join(' · ') + (s.subject ? ' · ' + s.subject : ''),
        'Add to this case', null, s.from_case));
    });
  }

  // ---------- internal note ----------
  // The team's most frequent step in Freshdesk. Any ticket of the case can take a note; open tickets come first.
  function renderNote() {
    var box = $('note-card'), on = !!(state.me && state.me.notes && state.data && (state.data.tickets || []).length);
    show(box, on);
    if (!on) return;
    var sel = clear($('note-ticket')), list = state.data.tickets.slice().sort(function (a, b) { return (a.is_final ? 1 : 0) - (b.is_final ? 1 : 0) || new Date(b.updated_at) - new Date(a.updated_at); });
    list.forEach(function (t) { sel.appendChild(new Option('Ticket ' + t.ticket_id + (t.type ? ' \u00B7 ' + t.type : '') + (t.is_final ? ' \u00B7 closed' : ''), t.ticket_id)); });
    show(sel, list.length > 1);
    $('note-state').textContent = '';
  }
  $('note-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = $('note-body').value.trim(), ticket = Number($('note-ticket').value), b = $('note-form').querySelector('button'), id = state.caseId;
    if (text.length < 2 || !ticket || b.disabled) return;
    b.disabled = true; $('note-state').textContent = 'Saving\u2026';
    api('/tickets/' + ticket + '/note', { method: 'POST', body: { body: text } }).then(function (r) {
      b.disabled = false;
      if (!r || r.ok === false) { $('note-state').textContent = ''; toast((r && r.error) || 'The note was not saved.'); return; }
      $('note-body').value = ''; $('note-state').textContent = 'Saved on ticket ' + ticket + '. It joins the history here within two minutes.';
      toast('Note saved on ticket ' + ticket + '.');
      setTimeout(function () { if (state.caseId === id) { delete caseCache[id]; loadCase(id); } }, 100000);
    }).catch(function (e) { b.disabled = false; $('note-state').textContent = ''; if (e.message !== 'signed out') toast('The note was not saved. Check the connection and try again.'); });
  });

  // ---------- other cases for this member ----------
  // A complaint or NOC often names a claim that has no ticket of its own, so it stands as its own case.
  // This card still shows the member's whole history, and lets a single follow-up ticket be moved into the right case.
  function loadRelated(id) {
    var box = $('related-card'); show(box, false);
    api('/cases/' + id + '/related').then(function (r) {
      if (state.caseId !== id) return;
      clear(box);
      var rows = r.rows || [], here = c0(), mine = state.data.tickets || [];
      show(box, true);
      add(box, add(el('div', 'panel-head'), el('h2', null, 'Other cases for this member'), rows.length ? el('span', 'pill grey', String(r.total)) : null));
      if (!rows.length) { box.appendChild(el('p', 'muted small', r.known ? 'No other case found for this member.' : 'The member is not named on this ticket, so other cases cannot be looked up.')); return; }
      var solo = mine.length === 1 && mine[0].role !== 'primary' ? mine[0] : null;
      rows.forEach(function (x) {
        var item = el('div', 'rel'), head = el('button', 'rel-open'); head.type = 'button';
        var days = here.opened_at && x.opened_at ? Math.round((new Date(x.opened_at) - new Date(here.opened_at)) / 86400000) : null;
        var when = days == null ? '' : days === 0 ? 'opened the same day' : Math.abs(days) + (Math.abs(days) === 1 ? ' day ' : ' days ') + (days < 0 ? 'before this one' : 'after this one');
        add(head, el('strong', null, x.claim_id ? 'Claim ' + x.claim_id : 'Ticket ' + x.first_ticket), el('span', 'pill ' + (x.status === 'closed' ? 'green' : 'teal'), x.status_label || x.status));
        head.addEventListener('click', function () { location.hash = '#/case/' + x.case_id; });
        add(item, head, el('div', 'rel-meta', [x.type, x.ticket_count > 1 ? x.ticket_count + ' tickets' : '', fmt(x.opened_at), when].filter(Boolean).join(' \u00B7 ')));
        if (x.latest) item.appendChild(el('div', 'rel-latest', x.latest));
        var foot = el('div', 'rel-foot'); foot.appendChild(el('span', 'muted small', x.why));
        if (solo && (x.roles || []).indexOf('primary') >= 0) {
          var mv = btn('Move ticket ' + solo.ticket_id + ' into this case', 'linklike', function () {
            if (mv.getAttribute('data-sure') !== '1') { mv.setAttribute('data-sure', '1'); mv.textContent = 'Click again to move ticket ' + solo.ticket_id + ' there'; return; }
            mv.disabled = true;
            api('/cases/' + x.case_id + '/link', { method: 'POST', body: { ticket_id: solo.ticket_id } }).then(function (res) {
              if (res && res.ok === false) { toast(res.error || 'Could not move the ticket.'); mv.disabled = false; return; }
              listCache = {}; caseCache = {}; toast('Ticket ' + solo.ticket_id + ' moved. Opening the case.'); location.hash = '#/case/' + x.case_id;
            }).catch(function (e) { if (e.message !== 'signed out') { toast('Could not move the ticket.'); mv.disabled = false; } });
          });
          foot.appendChild(mv);
        }
        item.appendChild(foot); box.appendChild(item);
      });
      if (r.total > rows.length) box.appendChild(el('p', 'muted small', 'Showing the ' + rows.length + ' most recent of ' + r.total + '. Search the member\u2019s name for the rest.'));
    }).catch(function () { /* the case itself is still usable without this card */ });
  }

  // ---------- ask about this case ----------
  function bubble(role, text) {
    var b = el('div', 'bubble ' + role, text);
    $('chat-log').appendChild(b);
    $('chat-log').scrollTop = $('chat-log').scrollHeight;
    return b;
  }
  function copyTool(b) {
    var row = el('div', 'bubble-tools');
    row.appendChild(btn('Copy', 'linklike', function () { copy(b.textContent); }));
    $('chat-log').appendChild(row);
  }
  function renderChat() {
    var log = clear($('chat-log')), msgs = state.data.chat || [];
    if (!msgs.length) log.appendChild(el('p', 'muted', 'Ask anything about this case: what happened, what is missing, what to tell the member. Nothing is sent to the member from here.'));
    // A question that never got an answer (the assistant was down, or the page was closed) must not sit there looking broken.
    var hanging = false;
    msgs.forEach(function (m, i) {
      var b = bubble(m.role, m.content);
      if (m.role === 'assistant') copyTool(b);
      else if (!msgs[i + 1] || msgs[i + 1].role !== 'assistant') { hanging = i === msgs.length - 1; bubble('assistant unanswered', 'This question did not get an answer: the assistant was not available at the time. Ask it again below.'); }
    });
    var chips = clear($('chat-chips'));
    if (!msgs.length || hanging) ASKS.forEach(function (q) { chips.appendChild(btn(q, ' ', function () { clear($('chat-chips')); ask(q); })); });
  }
  function ask(question) {
    question = String(question || '').trim();
    if (!question || asking || !state.caseId) return;
    var id = state.caseId;
    asking = true; $('chat-send').disabled = true;
    if (!(state.data.chat || []).length) clear($('chat-log'));
    clear($('chat-chips'));
    state.data.chat = (state.data.chat || []).concat([{ role: 'user', content: question }]);
    bubble('user', question);
    var out = bubble('assistant wait', ''), text = '';
    function finish(msg) {
      asking = false; $('chat-send').disabled = false;
      out.classList.remove('wait');
      if (msg) { out.textContent = msg; return; }
      if (state.caseId === id) state.data.chat.push({ role: 'assistant', content: text });
      copyTool(out);
    }
    fetch('/api/cases/' + id + '/chat', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'cms' }, body: JSON.stringify({ question: question }) })
      .then(function (res) {
        if (res.status === 401) { showLogin(); throw new Error('signed out'); }
        var type = res.headers.get('content-type') || '';
        if (!res.ok || type.indexOf('application/json') === 0) {
          return res.json().catch(function () { return {}; }).then(function (j) { finish(j.error && j.error.indexOf('_') < 0 ? j.error : 'The assistant could not answer just now. Try again in a moment.'); });
        }
        if (!res.body || !res.body.getReader) return res.text().then(function (t) { text = t; out.textContent = t; finish(); });
        var reader = res.body.getReader(), dec = new TextDecoder();
        function read() {
          return reader.read().then(function (r) {
            if (r.done) { finish(text ? null : 'The assistant did not answer. Try again.'); return; }
            text += dec.decode(r.value, { stream: true });
            out.textContent = text;
            $('chat-log').scrollTop = $('chat-log').scrollHeight;
            return read();
          });
        }
        return read();
      })
      .catch(function (e) { if (e.message !== 'signed out') finish(text || 'The connection dropped. Try again.'); else { asking = false; $('chat-send').disabled = false; } });
  }
  $('chat-open').addEventListener('click', function () { show($('chat'), true); show($('chat-open'), false); $('chat-input').focus(); $('chat-log').scrollTop = $('chat-log').scrollHeight; });
  $('chat-close').addEventListener('click', function () { show($('chat'), false); show($('chat-open'), true); });
  $('chat-form').addEventListener('submit', function (ev) { ev.preventDefault(); var v = $('chat-input').value; $('chat-input').value = ''; ask(v); });
  $('chat-input').addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('chat-form').requestSubmit(); } });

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
  function renderCase() { renderHero(); renderAi(); renderHistory(); renderLinks(); renderTickets(); if (!asking) renderChat(); }

  function pollBrief() {
    clearTimeout(briefTimer);
    if (!state.caseId || !briefPending() || state.briefTries > 30) return;
    briefTimer = setTimeout(function () {
      state.briefTries++;
      api('/cases/' + state.caseId).then(function (d) {
        if (!state.caseId) return;
        if (asking) d.chat = state.data.chat;
        state.data = d;
        if (briefPending()) pollBrief(); else renderCase();
      }).catch(function () {});
    }, state.briefTries < 12 ? 2500 : 6000);
  }
  function loadCase(id) {
    var cached = caseCache[id];
    if (cached && cached.data) { state.data = cached.data; renderCase(); }   // instant, then refreshed below
    else { ['case-head', 'member-card', 'brief-card', 'steps-card', 'docs-card', 'timeline', 'tickets'].forEach(function (x) { skeleton(clear($(x))); }); show($('link-card'), false); show($('reply-card'), false); }
    return api('/cases/' + encodeURIComponent(id)).then(function (d) {
      if (state.caseId !== id) return;
      if (asking && state.data) d.chat = state.data.chat;
      caseCache[id] = { at: Date.now(), data: d };
      state.data = d;
      renderCase();
      renderNote();
      loadKnowledge();
      loadRelated(id);
      loadCaseSla(id);
      // No brief yet (for example a closed case): ask for one, then wait for it.
      if (!d.chronology) api('/cases/' + id + '/brief', { method: 'POST' }).catch(function () {});
      state.briefTries = 0;
      pollBrief();
    }).catch(function (e) {
      if (e.message === 'signed out') return;
      if (e.status === 404 && e.data && e.data.moved_to) { delete caseCache[id]; toast('That case was joined with another one. Opening it.'); location.hash = '#/case/' + e.data.moved_to; return; }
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
  function step(by) { var i = state.order.indexOf(state.caseId); if (i < 0) return; var id = state.order[i + by]; if (id) location.hash = '#/case/' + id; }
  $('case-prev').addEventListener('click', function () { step(-1); });
  $('case-next').addEventListener('click', function () { step(1); });
  function renderStep() {
    var i = state.order.indexOf(state.caseId), on = i >= 0 && state.order.length > 1;
    show($('case-prev').parentNode, on);
    if (!on) return;
    $('case-prev').disabled = i === 0; $('case-next').disabled = i === state.order.length - 1;
    $('case-pos').textContent = (i + 1) + ' of ' + state.order.length + ' in this list';
    if (state.order[i + 1]) prefetch(state.order[i + 1]);   // the next case opens at once
  }

  // ---------- keyboard ----------
  document.addEventListener('keydown', function (ev) {
    var t = ev.target, typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    if (ev.metaKey || ev.ctrlKey || ev.altKey || $('app').hidden) return;
    if (ev.key === 'Escape') {
      if (!$('chat').hidden) { $('chat-close').click(); return; }   // first Esc closes the chat, the next one goes back
      if (typing) { t.blur(); return; }
      if (state.caseId) location.hash = '';
      return;
    }
    if (typing) return;
    if (ev.key === '/') { ev.preventDefault(); $('search').focus(); $('search').select(); return; }
    if (state.caseId) {
      if (ev.key === 'a' || ev.key === 'A') { ev.preventDefault(); $('chat-open').click(); }
      if (ev.key === 'j' || ev.key === 'J' || ev.key === 'ArrowRight') step(1);
      if (ev.key === 'k' || ev.key === 'K' || ev.key === 'ArrowLeft') step(-1);
      return;
    }
    if (ev.key === 'j' || ev.key === 'J' || ev.key === 'k' || ev.key === 'K') {
      var rows = [].slice.call($('rows').children), at = rows.indexOf(document.activeElement);
      var next = rows[Math.max(0, Math.min(rows.length - 1, at + (ev.key.toLowerCase() === 'j' ? 1 : -1)))] || rows[0];
      if (next) { ev.preventDefault(); next.focus(); next.scrollIntoView({ block: 'nearest' }); }
    }
  });

  // ---------- routing and refresh ----------
  function route() {
    var m = location.hash.match(/^#\/case\/([0-9a-f-]{36})$/i), pg = location.hash.match(/^#\/(due|sla|sent|help)$/);
    state.caseId = m ? m[1] : null;
    state.page = pg && !m ? pg[1] : null;
    clearTimeout(briefTimer);
    show($('list-view'), !state.caseId && !state.page); show($('case-view'), !!state.caseId); show($('page-view'), !!state.page);
    renderMenu();
    if (state.page) { $('page-title').textContent = PAGES[state.page][0]; $('page-sub').textContent = ''; PAGES[state.page][1]($('page-body')); show($('chat'), false); show($('chat-open'), false); if (!state.summary) loadSummary(); window.scrollTo(0, 0); return; }
    show($('chat'), false); show($('chat-open'), !!state.caseId);
    if (state.caseId) { state.view = 'summary'; state.lang = 'en'; state.find = ''; state.keyOnly = false; renderStep(); loadCase(state.caseId); window.scrollTo(0, 0); if (!state.summary) loadSummary(); }
    else { loadSummary(); loadList(); }
  }
  window.addEventListener('hashchange', route);
  function stopTimers() { clearInterval(listTimer); clearInterval(slaTimer); clearTimeout(briefTimer); listTimer = null; }
  function startPolling() {
    clearInterval(listTimer);
    // One light refresh a minute, only while the list is on screen and the tab is visible.
    listTimer = setInterval(function () {
      if (document.hidden || state.caseId) return;
      loadSummary().catch(function () {}); loadList().catch(function () {});
    }, 60000);
  }
  var slaTimer = null;
  function slaBadge() { clearInterval(slaTimer); var go = function () { if (!document.hidden && !$('app').hidden) loadAlerts().catch(function () {}); }; setTimeout(go, 2500); slaTimer = setInterval(go, 600000); }
  function hint(on) { try { if (on) sessionStorage.setItem('cms_in', '1'); else sessionStorage.removeItem('cms_in'); } catch (e) { /* storage can be blocked */ } }
  function hinted() { try { return sessionStorage.getItem('cms_in') === '1'; } catch (e) { return false; } }
  function enter() { show($('login'), false); show($('app'), true); recall(); renderTabs(); route(); startPolling(); slaBadge(); }
  function start() {
    // Signed in earlier in this tab: start loading the cases at once instead of waiting for the account check.
    var early = hinted();
    if (early) enter();
    api('/me').then(function (me) {
      var late = early && !state.me;
      state.me = me; hint(true);
      $('who').textContent = me.name || me.email;
      $('who-initials').textContent = initials(me.name || me.email);
      if (!early) enter();
      // The page was drawn before the account settings arrived: draw again what depends on them.
      else if (late) { if (state.page) route(); else if (state.caseId && state.data) { try { renderCase(); renderNote(); loadKnowledge(); } catch (e) { /* the case is still loading and will draw itself */ } } }
    }).catch(function () { hint(false); /* showLogin already ran on 401 */ });
  }
  start();
}());
