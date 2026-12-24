-- Update 44: proof and "please check" on each SLA alert, more patterns, the list behind each pattern, and the email summary.
alter table public.cms_sla_alerts add column if not exists hint text;

-- What the clock is based on, in plain words: when it started, what is still missing, and why this limit applies.
create or replace function public.cms_sla_proof(p_ticket bigint, p_clock text, p_rule text, p_started timestamptz, p_stopped timestamptz default null) returns jsonb language sql stable set search_path to '' as $$
  with t as (
    select k.status_label, k.custom_fields as cf, s.*, nullif(k.custom_fields->>'cf_transfer_date', '') as paid,
      coalesce(nullif(case when regexp_replace(coalesce(k.custom_fields->>'cf_claim_amount', ''), '[^0-9.]', '', 'g') ~ '^[0-9]+(\.[0-9]+)?$' then regexp_replace(k.custom_fields->>'cf_claim_amount', '[^0-9.]', '', 'g')::numeric end, 0), nullif(s.estimate, 0)) as amount,
      coalesce(s.appointment, case when k.custom_fields->>'cf_treatment_date' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}' then left(k.custom_fields->>'cf_treatment_date', 10)::date end) as appt
    from public.cms_fd_tickets k join public.cms_sla_signals s on s.ticket_id = k.ticket_id where k.ticket_id = p_ticket)
  select jsonb_build_object(
    'started', case p_clock when 'processing' then 'Documents complete' when 'settlement' then 'Claim approved' when 'complaint' then 'Complaint received' when 'log' then 'LOG requested' else 'Ticket received' end,
    'steps', (select coalesce(jsonb_agg(x order by o), '[]'::jsonb) from (
        select 1 o, jsonb_build_object('label', 'JD2 assessment passed', 'at', case when t.assessed_at >= p_started then t.assessed_at end) x where p_clock = 'processing'
        union all select 2, jsonb_build_object('label', 'Claim approved', 'at', case when t.approved_at >= p_started then t.approved_at end) where p_clock = 'processing'
        union all select 3, jsonb_build_object('label', 'First email from Ulink', 'at', t.first_out_at) where p_clock = 'ack' or p_rule in ('jti_complaint', 'jti_complaint_insurer')
        union all select 4, jsonb_build_object('label', 'LOG email sent', 'at', t.log_sent_at) where p_clock = 'log'
        union all select 5, jsonb_build_object('label', 'Payment date in Freshdesk', 'text', left(t.paid, 10)) where p_clock = 'settlement'
        union all select 6, jsonb_build_object('label', 'Closed or passed to the insurer', 'at', p_stopped) where p_rule = 'aya_complaint') y),
    'why', case p_rule
        when 'aya_processing_t3' then t.patient_type || ' claim of ' || to_char(t.amount, 'FM999,999,999') || ' MMK, which is within 300,000 MMK'
        when 'aya_processing_t4' then case when t.patient_type is null or t.amount is null then 'The patient type or the amount is missing' else t.patient_type || ' claim of ' || to_char(t.amount, 'FM999,999,999') || ' MMK, within Ulink''s NOC limit' end
        when 'aya_processing_t7' then 'Above Ulink''s NOC limit, or the case has an NOC ticket'
        when 'aya_processing_t10' then 'The status is ACS Pending Approval'
        when 'aya_log_6h' then 'Appointment on ' || to_char(t.appt, 'DD Mon YYYY') || ', less than 24 hours after the request'
        when 'aya_log_next_day' then case when t.appt is null then 'The appointment date is missing' else 'Appointment on ' || to_char(t.appt, 'DD Mon YYYY') || ', more than 24 hours after the request' end end,
    'limit', (select u.description from public.cms_sla_rules u where u.key = p_rule)) from t
$$;

-- Something in Freshdesk is missing or does not add up, so a person should look before trusting the alert.
create or replace function public.cms_sla_check(p_clock text, p_rule text, p_overdue boolean, p_started timestamptz, p_status text, p_hint text) returns text language sql stable set search_path to '' as $$
  select nullif(concat_ws(' ',
    case when p_clock = 'settlement' and p_overdue then 'Freshdesk does not record the payment. Check in IAS whether it is already paid.'
         when p_clock <> 'settlement' and p_hint is not null and p_hint <> 'Passed to the insurer' then p_hint || '.' end,
    case when p_clock = 'processing' and p_status ~ '^(JD3-Approved|JD4|Require JD4)' then 'The status is ' || p_status || ', but there is no approval note.'
         when p_clock = 'settlement' and p_status !~ '^(JD3-Approved|JD4|Require JD4)' then 'The claim was approved, but the status is now ' || p_status || '.' end,
    case when p_started < now() - interval '30 days' then 'Open for more than 30 days. It may only need closing.' end), '')
$$;

create or replace function public.cms_sla_scan() returns int language plpgsql set search_path to '' as $$
declare n int := 0;
begin
  if not pg_try_advisory_xact_lock(hashtext('public.cms_sla_scan')) then return 0; end if;
  if coalesce((select (value->>'at')::timestamptz from public.cms_sync_state where key = 'sla_scan'), '-infinity') > now() - interval '45 seconds' then return 0; end if;
  perform public.cms_sla_refresh(400);
  drop table if exists pg_temp.sla_q;
  create temp table pg_temp.sla_q on commit drop as select q.ticket_id, q.insurer_key, q.clock, q.rule_key, q.started_at, q.due_at, q.stopped_at, q.state, q.hint from public.cms_sla_clocks(null, null) q;
  update public.cms_sla_alerts a set cleared_at = coalesce(x.stopped_at, now()), outcome = coalesce(x.outcome, 'changed')
  from (select a2.id, z.stopped_at, case when z.state = 'breached' then 'overdue' else z.state end as outcome
          from public.cms_sla_alerts a2 left join pg_temp.sla_q z on z.ticket_id = a2.ticket_id and z.clock = a2.clock and z.started_at = a2.started_at
         where a2.cleared_at is null and (z.state is null or (case z.state when 'breached' then 'overdue' else z.state end) <> a2.level)) x
  where a.id = x.id;
  insert into public.cms_sla_alerts as a (ticket_id, clock, started_at, level, insurer_key, rule_key, due_at, raised_at, hint)
  select z.ticket_id, z.clock, z.started_at, case z.state when 'breached' then 'overdue' else 'soon' end, z.insurer_key, z.rule_key, z.due_at,
         case z.state when 'breached' then z.due_at else greatest(z.started_at, z.due_at - public.cms_sla_window(r.limit_hours, r.limit_calendar_days)) end, z.hint
  from pg_temp.sla_q z join public.cms_sla_rules r on r.key = z.rule_key where z.state in ('breached', 'soon')
  on conflict (ticket_id, clock, started_at, level) do update set due_at = excluded.due_at, rule_key = excluded.rule_key, insurer_key = excluded.insurer_key, hint = excluded.hint,
     raised_at = case when a.cleared_at is null and a.due_at = excluded.due_at then a.raised_at else excluded.raised_at end, cleared_at = null, outcome = null
  where a.cleared_at is not null or a.due_at <> excluded.due_at or a.rule_key <> excluded.rule_key or a.hint is distinct from excluded.hint;
  get diagnostics n = row_count;
  insert into public.cms_sync_state (key, value) values ('sla_scan', jsonb_build_object('at', now())) on conflict (key) do update set value = excluded.value;
  return n;
end $$;

do $do$
declare d text; n text;
begin
  select pg_get_functiondef('public.cms_api_sla_alerts(text)'::regprocedure) into d;
  if position('cms_sla_proof' in d) = 0 then
    n := replace(d, 'limit 1) as ack_name', 'limit 1) as ack_name, public.cms_sla_check(x.clock, x.rule_key, x.level = ''overdue'', x.started_at, k.status_label, x.hint) as please');
    n := replace(n, '''cleared'', count(*)', '''check'', count(*) filter (where cleared_at is null and please is not null), ''cleared'', count(*)');
    n := replace(n, '''ack_by'', coalesce(ack_name, ack_by)', '''check'', please, ''proof'', case when cleared_at is null then public.cms_sla_proof(ticket_id, clock, rule_key, started_at) end, ''ack_by'', coalesce(ack_name, ack_by)');
    if position('please)' in replace(n, ' ', '')) = 0 and position('''check'', please' in n) = 0 or position('cms_sla_proof' in n) = 0 or position('as please' in n) = 0 or position('please is not null' in n) = 0 then raise exception 'alerts anchor'; end if;
    execute n;
  end if;
  select pg_get_functiondef('public.cms_api_sla_case(uuid)'::regprocedure) into d;
  if position('cms_sla_proof' in d) = 0 then
    n := replace(d, '''hint'', q.hint', '''hint'', q.hint, ''proof'', public.cms_sla_proof(q.ticket_id, q.clock, q.rule_key, q.started_at, q.stopped_at)');
    if position('cms_sla_proof' in n) = 0 then raise exception 'case anchor'; end if;
    execute n;
  end if;
  -- Patterns: the rule key (to open the list), claim types, the period before, and what is coming up.
  select pg_get_functiondef('public.cms_api_sla_patterns(text,int)'::regprocedure) into d;
  if position('''coming''' in d) = 0 then
    n := replace(d, 'with q as materialized (', 'with w as materialized (select * from public.cms_sla_clocks(p_insurer, null)), q as materialized (');
    n := replace(n, 'from public.cms_sla_clocks(p_insurer, null) z join', 'from w z join');
    n := replace(n, 'jsonb_build_object(''name'', x.rule,', 'jsonb_build_object(''key'', x.rule_key, ''name'', x.rule, ''before'', (select jsonb_build_object(''due'', count(*), ''overdue'', count(*) filter (where b.stopped_at is null or b.stopped_at >= b.due_at)) from w b
                  where b.rule_key = x.rule_key and b.state <> ''paused'' and b.due_at <= now() - make_interval(days => v_days) and b.due_at > now() - make_interval(days => 2 * v_days) and now() - make_interval(days => 2 * v_days) > ''2026-10-12''),');
    n := replace(n, 'from (select q.rule, q.sort, count(*) due', 'from (select q.rule, q.rule_key, q.sort, count(*) due');
    n := replace(n, 'from q where q.insurer = n.insurer group by 1, 2) x)', 'from q where q.insurer = n.insurer group by 1, 2, 3) x)');
    n := replace(n, '''weekdays'', (select', '''types'', (select jsonb_agg(jsonb_build_object(''type'', x.t, ''due'', x.due, ''overdue'', x.overdue) order by x.overdue::numeric / x.due desc)
                 from (select coalesce(g.patient_type, ''Not recorded'') t, count(*) due, count(*) filter (where q.over) overdue from q join public.cms_sla_signals g on g.ticket_id = q.ticket_id where q.insurer = n.insurer and q.clock = ''processing'' group by 1 having count(*) >= 5) x),
     ''coming'', (select jsonb_agg(jsonb_build_object(''day'', x.d, ''n'', x.n, ''rules'', x.r) order by x.d)
                 from (select y.d, sum(y.n)::int n, string_agg(y.name || '' '' || y.n, '', '' order by y.n desc) r from (select ((w.due_at - interval ''1 minute'') at time zone ''Asia/Yangon'')::date d, u.name, count(*) n from w join public.cms_sla_rules u on u.key = w.rule_key join public.cms_insurers i on i.key = w.insurer_key
                        where i.name = n.insurer and w.state in (''ok'', ''soon'') and w.due_at < now() + interval ''8 days'' group by 1, 2) y group by y.d) x),
     ''weekdays'', (select');
    if position('''coming''' in n) = 0 or position('''before''' in n) = 0 or position('from w z join' in n) = 0 or position('group by 1, 2, 3) x)' in n) = 0 then raise exception 'patterns anchor'; end if;
    execute n;
  end if;
end $do$;

-- The overdue items behind a pattern, with the proof for each, so the numbers can be checked.
create or replace function public.cms_api_sla_late(p_insurer text default null, p_days int default 30, p_rule text default null, p_type text default null) returns jsonb language sql stable set search_path to '' as $$
  with q as materialized (
    select z.*, extract(epoch from coalesce(z.stopped_at, now()) - z.due_at) as late from public.cms_sla_clocks(p_insurer, null) z join public.cms_sla_signals g on g.ticket_id = z.ticket_id
    where z.state <> 'paused' and z.due_at <= now() and z.due_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 90))) and (z.stopped_at is null or z.stopped_at >= z.due_at)
      and (p_rule is null or z.rule_key = p_rule) and (p_type is null or (z.clock = 'processing' and coalesce(g.patient_type, 'Not recorded') = p_type)))
  select jsonb_build_object('total', (select count(*) from q), 'rows', coalesce((select jsonb_agg(jsonb_build_object('ticket_id', p.ticket_id, 'case_id', k.case_id, 'insurer', i.name, 'member_name', c.ai_member, 'claim_id', c.claim_id, 'status', k.status_label,
      'rule', u.name, 'started_at', p.started_at, 'due_at', p.due_at, 'stopped_at', p.stopped_at, 'state', p.state, 'check', case when p.stopped_at is null then public.cms_sla_check(p.clock, p.rule_key, true, p.started_at, k.status_label, p.hint) end,
      'proof', public.cms_sla_proof(p.ticket_id, p.clock, p.rule_key, p.started_at, p.stopped_at)) order by (p.stopped_at is null) desc, p.late desc)
    from (select * from q order by (q.stopped_at is null) desc, q.late desc limit 200) p join public.cms_fd_tickets k on k.ticket_id = p.ticket_id join public.cms_sla_rules u on u.key = p.rule_key join public.cms_insurers i on i.key = p.insurer_key
    left join public.cms_cases c on c.id = k.case_id), '[]'::jsonb))
$$;

-- The email summary: ticket numbers and links only, no member names.
drop function if exists public.cms_api_sla_digest(boolean);
create or replace function public.cms_api_sla_digest() returns jsonb language plpgsql set search_path to '' as $$
declare r jsonb;
begin
  perform public.cms_sla_scan();
  with a as materialized (
    select x.*, u.name as rule, i.name as insurer, k.status_label, public.cms_sla_check(x.clock, x.rule_key, x.level = 'overdue', x.started_at, k.status_label, x.hint) as please,
      row_number() over (partition by x.insurer_key, x.level order by (x.emailed_at is null) desc, case when x.level = 'soon' then x.due_at end, x.due_at desc) as rn
    from public.cms_sla_alerts x join public.cms_sla_rules u on u.key = x.rule_key join public.cms_insurers i on i.key = x.insurer_key join public.cms_fd_tickets k on k.ticket_id = x.ticket_id
    where x.cleared_at is null and x.ack_at is null
  ), g as (
    select a.insurer, a.level, a.insurer || ': ' || count(*) || case a.level when 'soon' then ' due soon' else ' overdue' end || E'\n'
        || (select string_agg('  ' || y.rule || ': ' || y.n, E'\n' order by y.n desc) from (select b.rule, count(*) n from a b where b.insurer = a.insurer and b.level = a.level group by 1) y) || E'\n\n'
        || string_agg('  Ticket ' || a.ticket_id || case when a.emailed_at is null then ' (new)' else '' end || E'\n    ' || a.rule || ', due by ' || to_char((a.due_at - interval '1 minute') at time zone 'Asia/Yangon', 'DD Mon HH24:MI') || ', status ' || coalesce(a.status_label, 'none')
             || case when a.please is not null then E'\n    Please check: ' || a.please else '' end || E'\n    https://ulinkclaimsteam.freshdesk.com/a/tickets/' || a.ticket_id, E'\n' order by a.rn) filter (where a.rn <= 10)
        || case when count(*) > 10 then E'\n  and ' || (count(*) - 10) || ' more in the CMS' else '' end as t
    from a group by a.insurer, a.level
  )
  select jsonb_build_object('send', (select count(*) from a) > 0, 'ids', (select coalesce(jsonb_agg(a.id), '[]'::jsonb) from a),
    'overdue', (select count(*) from a where level = 'overdue'), 'soon', (select count(*) from a where level = 'soon'), 'new', (select count(*) from a where emailed_at is null),
    'subject', 'Myanmar CMS SLA alerts: ' || (select count(*) from a where level = 'overdue') || ' overdue, ' || (select count(*) from a where level = 'soon') || ' due soon',
    'text', 'SLA alerts that nobody has marked as being handled, as of ' || to_char(now() at time zone 'Asia/Yangon', 'DD Mon YYYY HH24:MI') || E', Myanmar time.\nNew since the last email: ' || (select count(*) from a where emailed_at is null) || E'\n\n'
       || coalesce((select string_agg(g.t, E'\n\n----------\n\n' order by (g.level = 'soon'), g.insurer) from g), 'None.')
       || E'\n\nSee every alert, and press "I''m on it" for the ones you take: https://cms-uam-dashboard.vercel.app/#/sla') into r;
  return r;
end $$;
create or replace function public.cms_api_sla_digest_sent(p_ids bigint[]) returns jsonb language sql set search_path to '' as $$
  with u as (update public.cms_sla_alerts set emailed_at = now() where id = any (p_ids) and emailed_at is null returning 1) select jsonb_build_object('ok', true, 'marked', (select count(*) from u))
$$;

revoke execute on function public.cms_sla_proof(bigint, text, text, timestamptz, timestamptz), public.cms_sla_check(text, text, boolean, timestamptz, text, text), public.cms_api_sla_late(text, int, text, text), public.cms_api_sla_digest(), public.cms_api_sla_digest_sent(bigint[]) from public, anon, authenticated;
grant execute on function public.cms_sla_proof(bigint, text, text, timestamptz, timestamptz), public.cms_sla_check(text, text, boolean, timestamptz, text, text), public.cms_api_sla_late(text, int, text, text), public.cms_api_sla_digest(), public.cms_api_sla_digest_sent(bigint[]) to service_role;
