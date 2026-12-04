// Ulink Myanmar CMS dashboard. Plain JavaScript, no build step.
// Every value from the server is written with textContent, never as HTML.
(function () {
  'use strict';

  var PAGE = 50;
  var TABS = [
    ['open', 'Open'], ['needs_reply', 'Needs reply'], ['complaints', 'Complaints'],
    ['unlinked', 'Unlinked'], ['overdue', 'Overdue'], ['closed', 'Closed'], ['all', 'All']
  ];
  var KPIS = [
    ['open', 'Open cases'], ['needs_reply', 'Needs reply'], ['complaints', 'Open complaints'],
    ['unlinked', 'Unlinked'], ['overdue', 'Overdue in Freshdesk'], ['closed', 'Closed']
  ];
  var FILTERS = [['all', 'All'], ['email', 'Email'], ['notes', 'Notes']];
  var ROLE_LABEL = { primary: 'Claim / LOG', complaint: 'Complaint', noc: 'NOC', other: 'Other' };

  var state = { tab: 'open', insurer: '', q: '', offset: 0, total: 0, caseId: null, caseData: null, filter: 'all', me: null };
  var timer = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function show(n, on) { n.hidden = !on; }

  function fmt(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (isNaN(d)) return '';
    return d.toLocaleString('en-GB', { timeZone: 'Asia/Yangon', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function ago(ts) {
    if (!ts) return '';
    var mins = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    if (mins < 1440) return Math.round(mins / 60) + ' h ago';
    return Math.round(mins / 1440) + ' d ago';
  }

  function toast(text) {
    var t = $('toast');
    t.textContent = text;
    show(t, true);
    setTimeout(function () { show(t, false); }, 3500);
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

  // ---------- login ----------
  function showLogin() {
    stopPolling();
    show($('app'), false);
    show($('login'), true);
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

  $('logout').addEventListener('click', function () {
    api('/auth/logout', { method: 'POST' }).catch(function () {}).then(showLogin);
  });

  // ---------- list ----------
  function renderTabs() {
    var nav = $('tabs');
    clear(nav);
    TABS.forEach(function (t) {
      var b = el('button', null, t[1]);
      b.type = 'button';
      if (state.tab === t[0]) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', function () { state.tab = t[0]; state.offset = 0; renderTabs(); loadList(); });
      nav.appendChild(b);
    });
  }

  function loadSummary() {
    return api('/summary' + (state.insurer ? '?insurer=' + encodeURIComponent(state.insurer) : '')).then(function (s) {
      var box = $('kpis');
      clear(box);
      KPIS.forEach(function (k) {
        var b = el('button', 'card kpi' + (state.tab === k[0] ? ' active' : ''));
        b.type = 'button';
        b.appendChild(el('span', 'n', s[k[0]] == null ? 0 : s[k[0]]));
        b.appendChild(el('span', 'muted', k[1]));
        b.addEventListener('click', function () { state.tab = k[0]; state.offset = 0; renderTabs(); loadList(); loadSummary(); });
        box.appendChild(b);
      });
      var sel = $('insurer');
      if (!sel.options.length) {
        sel.appendChild(new Option('All insurers', ''));
        (s.insurers || []).forEach(function (i) { sel.appendChild(new Option(i.name, i.key)); });
      }
      var sync = s.sync || {};
      $('sync').textContent = 'Freshdesk synced up to ' + (fmt(sync.synced_up_to) || 'not yet') + ' (Myanmar time). Last sync run ' +
        (ago(sync.last_run) || 'unknown') + '. ' + (sync.waiting_for_detail ? sync.waiting_for_detail + ' tickets are still loading their emails.' : 'All ticket emails are loaded.');
    });
  }

  function flagBadges(r) {
    var td = el('td');
    if (r.needs_reply) td.appendChild(el('span', 'badge warn', 'Needs reply'));
    if (r.overdue) td.appendChild(el('span', 'badge bad', 'Overdue'));
    if (r.has_complaint) td.appendChild(el('span', 'badge bad', 'Complaint'));
    if (r.conflict) td.appendChild(el('span', 'badge warn', 'Link conflict'));
    else if (r.unlinked) td.appendChild(el('span', 'badge plain', 'Unlinked'));
    return td;
  }

  function loadList() {
    var qs = '?tab=' + state.tab + '&limit=' + PAGE + '&offset=' + state.offset;
    if (state.insurer) qs += '&insurer=' + encodeURIComponent(state.insurer);
    if (state.q) qs += '&q=' + encodeURIComponent(state.q);
    return api('/cases' + qs).then(function (data) {
      state.total = data.total || 0;
      var body = $('rows');
      clear(body);
      (data.rows || []).forEach(function (r) {
        var tr = el('tr');
        tr.tabIndex = 0;
        var c = el('td');
        c.appendChild(el('strong', null, r.claim_id || r.case_ref));
        c.appendChild(el('div', 'muted small', r.subject || ''));
        tr.appendChild(c);
        tr.appendChild(el('td', null, r.member_name || ''));
        tr.appendChild(el('td', null, r.insurer || ''));
        tr.appendChild(el('td', null, r.ticket_type || ''));
        var st = el('td');
        st.appendChild(el('span', 'badge ' + (r.status === 'closed' ? 'ok' : ''), r.status_label || r.status));
        tr.appendChild(st);
        tr.appendChild(el('td', null, r.ticket_count));
        tr.appendChild(flagBadges(r));
        tr.appendChild(el('td', null, fmt(r.last_activity_at)));
        function open() { location.hash = '#/case/' + r.id; }
        tr.addEventListener('click', open);
        tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') open(); });
        body.appendChild(tr);
      });
      show($('empty'), !(data.rows || []).length);
      var from = state.total ? state.offset + 1 : 0;
      $('page-info').textContent = from + ' to ' + Math.min(state.offset + PAGE, state.total) + ' of ' + state.total;
      $('prev').disabled = state.offset <= 0;
      $('next').disabled = state.offset + PAGE >= state.total;
    });
  }

  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - PAGE); loadList(); });
  $('next').addEventListener('click', function () { state.offset += PAGE; loadList(); });
  $('insurer').addEventListener('change', function () { state.insurer = this.value; state.offset = 0; loadSummary(); loadList(); });
  var searchTimer = null;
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
  function eventKind(e) { return e.type === 'note' ? 'notes' : 'email'; }
  function eventLabel(e) {
    if (e.type === 'ticket_created') return 'Ticket opened';
    if (e.type === 'email_in') return 'Email received';
    if (e.type === 'email_out') return 'Email sent by Ulink';
    if (e.type === 'note') return 'Internal note';
    return e.type;
  }

  function renderTimeline() {
    var d = state.caseData;
    var nav = $('filters');
    clear(nav);
    FILTERS.forEach(function (f) {
      var count = f[0] === 'all' ? d.events.length : d.events.filter(function (e) { return eventKind(e) === f[0]; }).length;
      var b = el('button', null, f[1] + ' (' + count + ')');
      b.type = 'button';
      if (state.filter === f[0]) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', function () { state.filter = f[0]; renderTimeline(); });
      nav.appendChild(b);
    });
    var box = $('timeline');
    clear(box);
    var list = d.events.filter(function (e) { return state.filter === 'all' || eventKind(e) === state.filter; });
    if (!list.length) { box.appendChild(el('p', 'muted', 'Nothing here yet.')); return; }
    list.forEach(function (e) {
      var item = el('div', 'event ' + (e.direction || ''));
      var head = el('div', 'event-head');
      head.appendChild(el('strong', null, eventLabel(e)));
      head.appendChild(el('span', 'muted small', fmt(e.at)));
      head.appendChild(el('span', 'badge plain', 'Ticket ' + e.ticket_id));
      item.appendChild(head);
      if (e.summary) item.appendChild(el('div', null, e.summary));
      if (e.title && e.type === 'ticket_created') item.appendChild(el('div', 'muted', e.title));
      var text = e.body || '';
      if (text) {
        var body = el('p', 'event-body', text);
        item.appendChild(body);
        if (text.length > 420 || text.split('\n').length > 6) {
          var more = el('button', 'link small', 'Show all');
          more.type = 'button';
          more.addEventListener('click', function () {
            var open = body.classList.toggle('open');
            more.textContent = open ? 'Show less' : 'Show all';
          });
          item.appendChild(more);
        }
      }
      if (e.attachments && e.attachments.length) {
        var ul = el('ul', 'files small muted');
        e.attachments.forEach(function (a) { ul.appendChild(el('li', null, a.name || 'file')); });
        item.appendChild(ul);
      }
      box.appendChild(item);
    });
  }

  function act(promise, done) {
    promise.then(function (res) {
      if (res && res.ok === false) { toast(res.error || 'Could not do that.'); return; }
      toast(done);
      loadCase(state.caseId);
    }).catch(function (e) { if (e.message !== 'signed out') toast('Something went wrong. Nothing was changed.'); });
  }

  function renderTickets() {
    var d = state.caseData;
    var box = $('tickets');
    clear(box);
    d.tickets.forEach(function (t) {
      var card = el('div', 'ticket');
      var top = el('div');
      top.appendChild(el('strong', null, 'Ticket ' + t.ticket_id));
      top.appendChild(document.createTextNode(' '));
      top.appendChild(el('span', 'badge', ROLE_LABEL[t.role] || t.role));
      top.appendChild(el('span', 'badge ' + (t.is_final ? 'ok' : 'plain'), t.status || ''));
      if (t.overdue) top.appendChild(el('span', 'badge bad', 'Overdue'));
      if (t.needs_reply) top.appendChild(el('span', 'badge warn', 'Needs reply'));
      card.appendChild(top);
      card.appendChild(el('div', 'small', t.subject || ''));
      card.appendChild(el('div', 'muted small', (t.type || 'No type') + ' · opened ' + fmt(t.created_at)));
      var why = t.link_reason === 'own case' ? (d.tickets.length > 1 ? 'First ticket of this case' : 'Not linked to another ticket')
        : 'Linked by: ' + (t.link_reason || 'unknown') + (t.link_status === 'conflict' ? ' (matches more than one case, please check)' : '');
      card.appendChild(el('div', 'muted small', why));
      var actions = el('div', 'ticket-actions');
      if (t.web_url && /^https:\/\/[a-z0-9-]+\.freshdesk\.com\//.test(t.web_url)) {
        var a = el('a', null, 'Open in Freshdesk');
        a.href = t.web_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        actions.appendChild(a);
      }
      if (t.needs_reply) {
        var h = el('button', null, 'Mark handled');
        h.type = 'button';
        h.addEventListener('click', function () { act(api('/tickets/' + t.ticket_id + '/handled', { method: 'POST' }), 'Marked as handled.'); });
        actions.appendChild(h);
      }
      if (d.tickets.length > 1) {
        var u = el('button', null, 'Unlink');
        u.type = 'button';
        u.addEventListener('click', function () {
          if (window.confirm('Remove ticket ' + t.ticket_id + ' from this case? It will become its own case.')) {
            act(api('/tickets/' + t.ticket_id + '/unlink', { method: 'POST' }), 'Ticket removed from this case.');
          }
        });
        actions.appendChild(u);
      }
      card.appendChild(actions);
      box.appendChild(card);
    });
  }

  function renderCase() {
    var d = state.caseData, c = d.case;
    var head = $('case-head');
    clear(head);
    var title = el('div', 'case-title');
    title.appendChild(el('h1', null, c.claim_id ? 'Claim ' + c.claim_id : c.case_ref));
    title.appendChild(el('span', 'badge ' + (c.status === 'closed' ? 'ok' : ''), c.status === 'closed' ? 'Closed' : 'Open'));
    if (c.needs_reply) title.appendChild(el('span', 'badge warn', 'Needs reply'));
    if (c.has_complaint) title.appendChild(el('span', 'badge bad', 'Complaint'));
    head.appendChild(title);
    head.appendChild(el('div', 'muted', [c.member_name, c.insurer, d.tickets.length + (d.tickets.length === 1 ? ' ticket' : ' tickets'), d.events.length + ' timeline entries'].filter(Boolean).join(' · ')));

    var rec = $('record');
    clear(rec);
    [['Case reference', c.case_ref], ['Claim number', c.claim_id], ['Policy number', c.policy_no], ['Member', c.member_name],
     ['Insurer', c.insurer], ['Opened', fmt(c.opened_at)], ['Last activity', fmt(c.last_activity_at)]].forEach(function (p) {
      if (!p[1]) return;
      rec.appendChild(el('dt', null, p[0]));
      rec.appendChild(el('dd', null, p[1]));
    });
    renderTickets();
    renderTimeline();
  }

  function loadCase(id) {
    return api('/cases/' + encodeURIComponent(id)).then(function (d) {
      state.caseData = d;
      renderCase();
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
    show($('list-view'), !state.caseId);
    show($('case-view'), !!state.caseId);
    if (state.caseId) { state.filter = 'all'; loadCase(state.caseId); window.scrollTo(0, 0); }
    else { loadSummary(); loadList(); }
  }
  window.addEventListener('hashchange', route);

  function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }
  function startPolling() {
    stopPolling();
    // One light refresh a minute, only while the list is on screen and the tab is visible.
    timer = setInterval(function () {
      if (document.hidden || state.caseId) return;
      loadSummary().catch(function () {});
      loadList().catch(function () {});
    }, 60000);
  }

  function start() {
    api('/me').then(function (me) {
      state.me = me;
      $('who').textContent = me.name || me.email;
      show($('login'), false);
      show($('app'), true);
      renderTabs();
      route();
      startPolling();
    }).catch(function () { /* showLogin already ran on 401 */ });
  }

  start();
}());
