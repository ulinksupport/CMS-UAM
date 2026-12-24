-- Update 41: SLA alerts, alert patterns, ticket updates (status, priority, type, tags, fields), new-ticket creation off.

-- 1. The working-day lookup read the calendar from its first day for every clock. One join does the same work.
do $do$
declare d text; n text;
begin
  select pg_get_functiondef('public.cms_sla_clocks(text,uuid)'::regprocedure) into d;
  if position('left join public.cms_sla_calendar b on' in d) > 0 and position('wd.day' in d) = 0 then
    n := replace(d, '((select min(e.day) from public.cms_sla_calendar e where e.seq = b.seq + r.limit_working_days) + 1)::timestamp', '(wd.day + 1)::timestamp');
    n := replace(n, $a$left join public.cms_sla_calendar b on b.day = (c.started_at at time zone 'Asia/Yangon')::date$a$,
      $b$left join public.cms_sla_calendar b on b.day = (c.started_at at time zone 'Asia/Yangon')::date
    left join (select e.seq, min(e.day) as day from public.cms_sla_calendar e group by e.seq) wd on wd.seq = b.seq + r.limit_working_days$b$);
    if position('wd.day + 1' in n) = 0 or position('wd on wd.seq' in n) = 0 then raise exception 'clocks anchor'; end if;
    execute n;
  end if;
end $do$;

-- How long before the limit a clock counts as due soon. The same windows cms_sla_clocks uses.
create or replace function public.cms_sla_window(p_hours int, p_calendar_days int) returns interval language sql immutable set search_path to '' as $$
  select case when p_hours is not null then interval '3 hours' when p_calendar_days is not null then interval '8 hours' else interval '24 hours' end
$$;

-- 2. Alerts. One row per ticket, clock and level; raised_at is the moment the limit came near or passed, not the moment of the check.
create table if not exists public.cms_sla_alerts (
  id bigint generated always as identity primary key,
  ticket_id bigint not null, clock text not null, started_at timestamptz not null,
  level text not null check (level in ('soon', 'overdue')),
  insurer_key text not null, rule_key text not null, due_at timestamptz not null, raised_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  ack_by text, ack_at timestamptz, ack_note text,
  cleared_at timestamptz, outcome text, emailed_at timestamptz,
  unique (ticket_id, clock, started_at, level)
);
create index if not exists cms_sla_alerts_open on public.cms_sla_alerts (insurer_key) where cleared_at is null;
create index if not exists cms_sla_alerts_cleared on public.cms_sla_alerts (cleared_at desc) where cleared_at is not null;
alter table public.cms_sla_alerts enable row level security;
revoke all on public.cms_sla_alerts from public, anon, authenticated;

create or replace function public.cms_sla_scan() returns int language plpgsql set search_path to '' as $$
declare n int := 0;
begin
  if not pg_try_advisory_xact_lock(hashtext('public.cms_sla_scan')) then return 0; end if;
  if coalesce((select (value->>'at')::timestamptz from public.cms_sync_state where key = 'sla_scan'), '-infinity') > now() - interval '45 seconds' then return 0; end if;
  perform public.cms_sla_refresh(400);
  create temp table if not exists pg_temp.sla_q (ticket_id bigint, insurer_key text, clock text, rule_key text, started_at timestamptz, due_at timestamptz, stopped_at timestamptz, state text) on commit drop;
  truncate pg_temp.sla_q;
  insert into pg_temp.sla_q select q.ticket_id, q.insurer_key, q.clock, q.rule_key, q.started_at, q.due_at, q.stopped_at, q.state from public.cms_sla_clocks(null, null) q;
  update public.cms_sla_alerts a set cleared_at = coalesce(x.stopped_at, now()), outcome = coalesce(x.outcome, 'changed')
  from (select a2.id, z.stopped_at, case when z.state = 'breached' then 'overdue' else z.state end as outcome
          from public.cms_sla_alerts a2 left join pg_temp.sla_q z on z.ticket_id = a2.ticket_id and z.clock = a2.clock and z.started_at = a2.started_at
         where a2.cleared_at is null and (z.state is null or (case z.state when 'breached' then 'overdue' else z.state end) <> a2.level)) x
  where a.id = x.id;
  insert into public.cms_sla_alerts as a (ticket_id, clock, started_at, level, insurer_key, rule_key, due_at, raised_at)
  select z.ticket_id, z.clock, z.started_at, case z.state when 'breached' then 'overdue' else 'soon' end, z.insurer_key, z.rule_key, z.due_at,
         case z.state when 'breached' then z.due_at else greatest(z.started_at, z.due_at - public.cms_sla_window(r.limit_hours, r.limit_calendar_days)) end
  from pg_temp.sla_q z join public.cms_sla_rules r on r.key = z.rule_key where z.state in ('breached', 'soon')
  on conflict (ticket_id, clock, started_at, level) do update set due_at = excluded.due_at, rule_key = excluded.rule_key, insurer_key = excluded.insurer_key,
     raised_at = case when a.cleared_at is null and a.due_at = excluded.due_at then a.raised_at else excluded.raised_at end, cleared_at = null, outcome = null
  where a.cleared_at is not null or a.due_at <> excluded.due_at or a.rule_key <> excluded.rule_key;
  get diagnostics n = row_count;
  insert into public.cms_sync_state (key, value) values ('sla_scan', jsonb_build_object('at', now())) on conflict (key) do update set value = excluded.value;
  return n;
end $$;

create or replace function public.cms_api_sla_alerts(p_insurer text default null) returns jsonb language plpgsql set search_path to '' as $$
declare r jsonb;
begin
  perform public.cms_sla_scan();
  with a as (
    select x.*, u.name as rule, u.description as rule_text, i.name as insurer, k.case_id, k.status_label, c.ai_member, c.claim_id,
           (select g.display_name from public.agents g where lower(g.email) = lower(x.ack_by) limit 1) as ack_name
    from public.cms_sla_alerts x join public.cms_sla_rules u on u.key = x.rule_key join public.cms_insurers i on i.key = x.insurer_key
    join public.cms_fd_tickets k on k.ticket_id = x.ticket_id left join public.cms_cases c on c.id = k.case_id
    where (p_insurer is null or x.insurer_key = p_insurer) and (x.cleared_at is null or x.cleared_at > now() - interval '7 days')
  )
  select jsonb_build_object('at', (select value->>'at' from public.cms_sync_state where key = 'sla_scan'),
    'counts', jsonb_build_object('overdue', count(*) filter (where cleared_at is null and level = 'overdue'), 'soon', count(*) filter (where cleared_at is null and level = 'soon'),
       'new', count(*) filter (where cleared_at is null and ack_at is null), 'handled', count(*) filter (where cleared_at is null and ack_at is not null),
       'cleared', count(*) filter (where cleared_at is not null and outcome in ('met', 'late'))),
    'newest', max(id) filter (where cleared_at is null),
    'alerts', coalesce(jsonb_agg(jsonb_build_object('id', id, 'level', level, 'ticket_id', ticket_id, 'case_id', case_id, 'insurer', insurer, 'member_name', ai_member, 'claim_id', claim_id,
        'status', status_label, 'clock', clock, 'rule', rule, 'text', rule_text, 'started_at', started_at, 'due_at', due_at, 'raised_at', raised_at,
        'ack_by', coalesce(ack_name, ack_by), 'ack_at', ack_at, 'ack_note', ack_note) order by (ack_at is not null), (level = 'soon') desc, case when level = 'soon' then due_at end, due_at desc)
        filter (where cleared_at is null), '[]'::jsonb)) into r from a;
  return r;
end $$;

create or replace function public.cms_api_sla_ack(p_id bigint, p_actor text, p_note text default null, p_undo boolean default false) returns jsonb language plpgsql set search_path to '' as $$
begin
  update public.cms_sla_alerts set ack_by = case when p_undo then null else p_actor end, ack_at = case when p_undo then null else now() end,
         ack_note = case when p_undo then null else nullif(left(btrim(coalesce(p_note, '')), 300), '') end
  where id = p_id and cleared_at is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'This alert is already cleared.'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- 3. Alert patterns: every clock whose limit fell inside the period, whether or not anyone had the CMS open. Clocks waiting for documents are left out.
create or replace function public.cms_api_sla_patterns(p_insurer text default null, p_days int default 30) returns jsonb language plpgsql set search_path to '' as $$
declare v_days int := greatest(1, least(coalesce(p_days, 30), 90)); r jsonb;
begin
  perform public.cms_sla_refresh(400);
  with q as materialized (
    select z.*, u.name as rule, u.sort, i.name as insurer, z.started_at at time zone 'Asia/Yangon' as began,
           (z.stopped_at is null or z.stopped_at >= z.due_at) as over,
           (z.stopped_at is null or z.stopped_at > z.due_at - public.cms_sla_window(u.limit_hours, u.limit_calendar_days)) as warned,
           extract(epoch from coalesce(z.stopped_at, now()) - z.due_at) / 86400 as late_days
    from public.cms_sla_clocks(p_insurer, null) z join public.cms_sla_rules u on u.key = z.rule_key join public.cms_insurers i on i.key = z.insurer_key
    where z.state <> 'paused' and z.due_at <= now() and z.due_at > now() - make_interval(days => v_days)
  ), s as (
    select q.insurer, q.over, extract(epoch from g.assessed_at - q.started_at) / 86400 as to_assessed, extract(epoch from q.stopped_at - g.assessed_at) / 86400 as to_approved
    from q join public.cms_sla_signals g on g.ticket_id = q.ticket_id
    where q.clock = 'processing' and g.assessed_at >= q.started_at and g.approved_at >= g.assessed_at and q.stopped_at = g.approved_at
  )
  select jsonb_build_object('at', now(), 'days', v_days, 'insurers', coalesce((select jsonb_agg(jsonb_build_object(
     'insurer', n.insurer, 'due', n.due, 'warned', n.warned, 'overdue', n.overdue, 'open', n.still_open,
     'rules', (select jsonb_agg(jsonb_build_object('name', x.rule, 'due', x.due, 'warned', x.warned, 'overdue', x.overdue, 'open', x.still_open, 'late_days', x.late) order by x.sort)
                 from (select q.rule, q.sort, count(*) due, count(*) filter (where q.warned) warned, count(*) filter (where q.over) overdue, count(*) filter (where q.stopped_at is null) still_open,
                              round((percentile_cont(0.5) within group (order by q.late_days) filter (where q.over))::numeric, 1) late from q where q.insurer = n.insurer group by 1, 2) x),
     'weekdays', (select jsonb_agg(jsonb_build_object('day', x.d, 'due', x.due, 'overdue', x.overdue) order by x.d)
                 from (select extract(isodow from q.began)::int d, count(*) due, count(*) filter (where q.over) overdue from q where q.insurer = n.insurer group by 1) x),
     'hours', (select jsonb_agg(jsonb_build_object('band', x.b, 'due', x.due, 'overdue', x.overdue) order by x.b)
                 from (select case when extract(hour from q.began) < 12 then 1 when extract(hour from q.began) < 17 then 2 else 3 end b, count(*) due, count(*) filter (where q.over) overdue
                         from q where q.insurer = n.insurer and q.clock in ('ack', 'log', 'complaint') group by 1) x),
     'bands', (select jsonb_build_object('d1', count(*) filter (where q.late_days < 1), 'd3', count(*) filter (where q.late_days >= 1 and q.late_days < 3), 'd7', count(*) filter (where q.late_days >= 3 and q.late_days < 7), 'more', count(*) filter (where q.late_days >= 7))
                 from q where q.insurer = n.insurer and q.over),
     'weeks', (select jsonb_agg(jsonb_build_object('week', x.w, 'due', x.due, 'overdue', x.overdue) order by x.w)
                 from (select date_trunc('week', (q.due_at - interval '1 minute') at time zone 'Asia/Yangon')::date w, count(*) due, count(*) filter (where q.over) overdue from q where q.insurer = n.insurer group by 1) x),
     'stuck', (select jsonb_agg(jsonb_build_object('status', x.st, 'n', x.n) order by x.n desc, x.st)
                 from (select coalesce(k.status_label, 'No status') st, count(*) n from q join public.cms_fd_tickets k on k.ticket_id = q.ticket_id where q.insurer = n.insurer and q.stopped_at is null group by 1 order by 2 desc limit 8) x),
     'stages', (select jsonb_agg(jsonb_build_object('over', x.over, 'n', x.n, 'to_assessed', x.a, 'to_approved', x.b) order by x.over)
                 from (select s.over, count(*) n, round((percentile_cont(0.5) within group (order by s.to_assessed))::numeric, 1) a, round((percentile_cont(0.5) within group (order by s.to_approved))::numeric, 1) b from s where s.insurer = n.insurer group by 1) x),
     'repeat', (select jsonb_agg(jsonb_build_object('case_id', x.case_id, 'member_name', c.ai_member, 'claim_id', c.claim_id, 'case_ref', c.case_ref, 'n', x.n, 'rules', x.rules) order by x.n desc, x.latest desc)
                 from (select q.case_id, count(*) n, max(q.due_at) latest, string_agg(distinct q.rule, ', ') rules from q where q.insurer = n.insurer and q.over and q.case_id is not null group by 1 having count(*) > 1 order by 2 desc, 3 desc limit 10) x
                 join public.cms_cases c on c.id = x.case_id)) order by n.insurer)
     from (select q.insurer, count(*) due, count(*) filter (where q.warned) warned, count(*) filter (where q.over) overdue, count(*) filter (where q.stopped_at is null) still_open from q group by 1) n), '[]'::jsonb)) into r;
  return r;
end $$;

-- 4. A summary of open alerts for an email: ticket numbers and links only, no member names. p_mark records what was included.
create or replace function public.cms_api_sla_digest(p_mark boolean default false) returns jsonb language plpgsql set search_path to '' as $$
declare v_over int; v_soon int; v_new int; v_body text;
begin
  perform public.cms_sla_scan();
  select count(*) filter (where level = 'overdue'), count(*) filter (where level = 'soon'), count(*) filter (where emailed_at is null) into v_over, v_soon, v_new
  from public.cms_sla_alerts where cleared_at is null and ack_at is null;
  select string_agg(b.t, E'\n\n' order by b.o) into v_body from (
    select min(case a.level when 'soon' then 1 else 2 end) * 10 + row_number() over (partition by a.level order by i.name) as o,
      i.name || ', ' || case a.level when 'soon' then 'due soon' else 'overdue' end || ' (' || count(*) || ')' || E'\n' ||
      string_agg('  Ticket ' || a.ticket_id || ', ' || u.name || ', due by ' || to_char((a.due_at - interval '1 minute') at time zone 'Asia/Yangon', 'DD Mon HH24:MI') || case when a.emailed_at is null then ', new' else '' end
        || E'\n  https://ulinkclaimsteam.freshdesk.com/a/tickets/' || a.ticket_id, E'\n' order by a.due_at) filter (where a.rn <= 25)
      || case when count(*) > 25 then E'\n  and ' || (count(*) - 25) || ' more in the CMS' else '' end as t
    from (select x.*, row_number() over (partition by x.insurer_key, x.level order by (x.emailed_at is null) desc, x.due_at desc) rn from public.cms_sla_alerts x where x.cleared_at is null and x.ack_at is null) a
    join public.cms_sla_rules u on u.key = a.rule_key join public.cms_insurers i on i.key = a.insurer_key group by i.name, a.level) b;
  if p_mark then update public.cms_sla_alerts set emailed_at = now() where cleared_at is null and ack_at is null and emailed_at is null; end if;
  return jsonb_build_object('send', v_over + v_soon > 0, 'overdue', v_over, 'soon', v_soon, 'new', v_new,
    'subject', 'SLA alerts: ' || v_over || ' overdue, ' || v_soon || ' due soon',
    'text', 'Open SLA alerts that nobody has marked as being handled. Times are Myanmar time.' || E'\n\n' || coalesce(v_body, 'None.') || E'\n\nAll alerts: https://cms-uam-dashboard.vercel.app/#/sla');
end $$;

-- 5. Ticket updates.
create or replace function public.cms_api_ticket_options(p_ticket bigint) returns jsonb language sql stable set search_path to '' as $$
  with k as (select insurer_key from public.cms_fd_tickets where ticket_id = p_ticket)
  select jsonb_build_object('tags', coalesce((select jsonb_agg(q.t order by q.n desc) from (select u.t, count(*) n from public.cms_fd_tickets z cross join lateral unnest(z.tags) u(t)
     where z.insurer_key is not distinct from (select insurer_key from k) group by 1 order by 2 desc limit 40) q), '[]'::jsonb))
$$;

do $do$
declare d text; n text;
begin
  select pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure) into d;
  if position('''updates''' in d) = 0 then
    n := replace(d, '''reply_enabled'', coalesce(', $a$'updates', coalesce((select value->'test_tickets' from s) @> to_jsonb(p_ticket), false) or coalesce((select (value->>'updates_enabled')::boolean from s), false),
    'reply_enabled', coalesce($a$);
    -- The JD statuses are shared by every insurer in Freshdesk, so each insurer can use all of them.
    n := replace(n, 'and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)', 'and (insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key) or status_label ~ ''^JD[1-4]'')');
    if position('''updates''' in n) = 0 or position('^JD[1-4]' in n) = 0 then raise exception 'write check anchor'; end if;
    execute n;
  end if;
  select pg_get_functiondef('public.cms_api_writes(integer)'::regprocedure) into d;
  if position('''changes''' in d) = 0 then
    n := replace(d, '''to'', w.detail->>''to'',', $a$'changes', case w.action when 'update' then w.detail->'changes' when 'type' then jsonb_build_object('type', w.detail->>'to') end, 'to', case when w.action <> 'type' then w.detail->>'to' end,$a$);
    if position('''changes''' in n) = 0 then raise exception 'writes anchor'; end if;
    execute n;
  end if;
  -- New tickets: nobody, admins included, while the switch is off.
  select pg_get_functiondef('public.cms_api_create_check(text,text,text)'::regprocedure) into d;
  n := regexp_replace(d, '\s+or \(\(select is_test from t\) and p_role = ''admin''\)', '');
  if position('or ((select is_test' in n) > 0 then raise exception 'create check anchor'; end if;
  execute n;
end $do$;
update public.cms_sync_state set value = value || '{"create_enabled": false, "updates_enabled": true}'::jsonb where key = 'write_settings';

revoke execute on function public.cms_sla_window(int, int), public.cms_sla_scan(), public.cms_api_sla_alerts(text), public.cms_api_sla_ack(bigint, text, text, boolean), public.cms_api_sla_patterns(text, int), public.cms_api_sla_digest(boolean), public.cms_api_ticket_options(bigint) from public, anon, authenticated;
grant execute on function public.cms_sla_window(int, int), public.cms_sla_scan(), public.cms_api_sla_alerts(text), public.cms_api_sla_ack(bigint, text, text, boolean), public.cms_api_sla_patterns(text, int), public.cms_api_sla_digest(boolean), public.cms_api_ticket_options(bigint) to service_role;
grant select, insert, update on public.cms_sla_alerts to service_role;
