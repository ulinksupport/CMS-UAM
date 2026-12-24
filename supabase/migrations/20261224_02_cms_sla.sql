-- SLA clocks for the Myanmar CMS. Targets: JTI from the call of 2 Dec 2026, AYA SOMPO from Dr Kyu Kyu Naing on 22 Dec 2026.
-- Everything is worked out from what Freshdesk already holds. Nothing is written to Freshdesk.

-- ---------- working days ----------
create table if not exists public.cms_sla_holidays (day date primary key, name text not null);
create table if not exists public.cms_sla_calendar (day date primary key, working boolean not null, seq int not null);
alter table public.cms_sla_holidays enable row level security;
alter table public.cms_sla_calendar enable row level security;

insert into public.cms_sla_holidays (day, name) values
  ('2026-07-19','Martyrs'' Day'),('2026-07-29','Full Moon of Waso'),
  ('2026-10-25','Thadingyut'),('2026-10-26','Thadingyut'),('2026-10-27','Thadingyut'),('2026-11-08','Deepavali'),
  ('2026-11-23','Tazaungmone'),('2026-11-24','Tazaungmone'),('2026-12-04','National Day'),('2026-12-25','Christmas Day'),
  ('2027-01-01','New Year''s Day'),('2027-01-04','Independence Day'),('2027-01-08','Karen New Year'),('2027-02-07','Chinese New Year'),
  ('2027-02-12','Union Day'),('2027-03-01','Peasants'' Day'),('2027-03-02','Peasants'' Day'),('2027-03-22','Full Moon of Tabaung'),('2027-03-27','Armed Forces Day'),
  ('2027-04-10','Thingyan'),('2027-04-11','Thingyan'),('2027-04-12','Thingyan'),('2027-04-13','Thingyan'),('2027-04-14','Thingyan'),
  ('2027-04-15','Thingyan'),('2027-04-16','Thingyan'),('2027-04-17','Thingyan'),('2027-04-18','Thingyan'),
  ('2027-05-01','Labour Day'),('2027-05-20','Full Moon of Kason'),('2027-05-21','Full Moon of Kason'),('2027-07-18','Full Moon of Waso'),('2027-07-19','Martyrs'' Day'),
  ('2027-10-14','Thadingyut'),('2027-10-15','Thadingyut'),('2027-10-16','Thadingyut'),('2027-11-13','Full Moon of Tazaungmone'),
  ('2027-11-22','National Victory Day'),('2027-11-23','National Victory Day'),('2027-12-25','Christmas Day'),('2027-12-27','Karen New Year'),('2027-12-28','Karen New Year')
on conflict (day) do nothing;

insert into public.cms_sync_state (key, value, updated_at)
values ('sla_settings', '{"weekend": [6, 7], "since": "2026-10-01"}'::jsonb, now()) on conflict (key) do nothing;

-- Run again after changing the holidays or the weekend (ISO day numbers: 6 = Saturday, 7 = Sunday).
create or replace function public.cms_sla_rebuild_calendar() returns int language plpgsql set search_path to '' as $f$
declare w jsonb := coalesce((select value->'weekend' from public.cms_sync_state where key = 'sla_settings'), '[6,7]'::jsonb); n int;
begin
  delete from public.cms_sla_calendar where true;
  insert into public.cms_sla_calendar (day, working, seq)
  select x.day, x.working, sum(case when x.working then 1 else 0 end) over (order by x.day)
  from (select g::date as day, not (w @> to_jsonb(extract(isodow from g)::int)) and not exists (select 1 from public.cms_sla_holidays h where h.day = g::date) as working
        from generate_series('2026-06-01'::date, '2028-01-31'::date, interval '1 day') g) x;
  get diagnostics n = row_count;
  return n;
end $f$;
select public.cms_sla_rebuild_calendar();
create index if not exists cms_sla_calendar_seq on public.cms_sla_calendar (seq, day);

-- ---------- rules ----------
alter table public.cms_sla_rules add column if not exists limit_calendar_days int;
alter table public.cms_sla_rules add column if not exists limit_hours int;
alter table public.cms_sla_rules add column if not exists clock text;
alter table public.cms_sla_rules add column if not exists insurer_key text;
alter table public.cms_sla_rules add column if not exists sort int;

insert into public.cms_sla_rules (key, insurer_key, clock, sort, name, description, trigger_kind, stop_kind, limit_working_days, limit_calendar_days, limit_hours, applies_to, active, warn_at_percent, working_hours_only, alert_role, updated_at, updated_by) values
 ('jti_ack','jti','ack',1,'First reply','First email back to the member, within 2 working days.','ticket_created','first_ulink_reply',2,null,null,'{"insurer":"jti"}',true,75,false,'operation_manager',now(),'call of 2 Dec 2026'),
 ('jti_processing','jti','processing',2,'Claim processing','From documents complete to approval, within 7 working days.','documents_complete','claim_decision',7,null,null,'{"insurer":"jti"}',true,75,false,'operation_manager',now(),'call of 2 Dec 2026'),
 ('jti_settlement','jti','settlement',3,'Claim settlement','From approval to payment, within 3 working days.','claim_approved','claim_settled',3,null,null,'{"insurer":"jti"}',true,75,false,'operation_manager',now(),'call of 2 Dec 2026'),
 ('jti_complaint','jti','complaint',4,'Complaint','Reply to the complaint within 3 working days.','complaint_received','ulink_reply',3,null,null,'{"insurer":"jti"}',true,75,false,'operation_manager',now(),'call of 2 Dec 2026'),
 ('jti_complaint_insurer','jti','complaint',5,'Complaint needing the insurer','3 working days, plus 3 more when the insurer must answer.','complaint_received','ulink_reply',6,null,null,'{"insurer":"jti"}',true,75,false,'operation_manager',now(),'call of 2 Dec 2026'),
 ('aya_ack','aya_sompo','ack',1,'First reply','Acknowledge and reply within 1 calendar day.','ticket_created','first_ulink_reply',null,1,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_processing_t3','aya_sompo','processing',2,'Claim processing T3','Outpatient claim up to 300,000 MMK: 2 to 3 working days from documents complete.','documents_complete','claim_decision',3,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_processing_t4','aya_sompo','processing',3,'Claim processing T4','Outpatient above 300,000 MMK, and all inpatient, up to Ulink''s NOC limit: 3 to 4 working days.','documents_complete','claim_decision',4,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_processing_t7','aya_sompo','processing',4,'Claim processing T7','Above Ulink''s NOC limit, needs AYA SOMPO approval: 7 working days.','documents_complete','claim_decision',7,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_processing_t10','aya_sompo','processing',5,'Claim processing T10','Above the AYA SOMPO limit, needs ACS and MGEN approval: 10 working days.','documents_complete','claim_decision',10,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_settlement','aya_sompo','settlement',6,'Claim settlement','From approval to payment, within 2 working days.','claim_approved','claim_settled',2,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_complaint','aya_sompo','complaint',7,'Complaint','Resolved by Ulink, or passed to the insurer, within 3 working days.','complaint_received','complaint_resolved',3,null,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_log_next_day','aya_sompo','log',8,'LOG, appointment over 24 hours away','Issue the LOG by the next calendar day.','log_requested','log_issued',null,1,null,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026'),
 ('aya_log_6h','aya_sompo','log',9,'LOG, appointment within 24 hours','Issue the LOG within 6 hours. Emergencies have 3 hours from the hotline call, which Freshdesk does not record.','log_requested','log_issued',null,null,6,'{"insurer":"aya_sompo"}',true,75,false,'operation_manager',now(),'Dr Kyu Kyu Naing, 22 Dec 2026')
on conflict (key) do update set insurer_key = excluded.insurer_key, clock = excluded.clock, sort = excluded.sort, name = excluded.name, description = excluded.description,
  limit_working_days = excluded.limit_working_days, limit_calendar_days = excluded.limit_calendar_days, limit_hours = excluded.limit_hours, active = excluded.active, updated_at = now(), updated_by = excluded.updated_by;

-- ---------- what the emails and notes of a ticket say about its dates ----------
create table if not exists public.cms_sla_signals (
  ticket_id bigint primary key, computed_at timestamptz not null default now(),
  docs_at timestamptz, approved_at timestamptz, first_out_at timestamptz, log_sent_at timestamptz,
  over_limit boolean not null default false, patient_type text, appointment date, estimate numeric);
alter table public.cms_sla_signals enable row level security;

create or replace function public.cms_sla_refresh(p_limit int default 400) returns int language plpgsql set search_path to '' as $f$
declare n int;
begin
  if not pg_try_advisory_xact_lock(hashtext('public.cms_sla_refresh')) then return 0; end if;
  with todo as (
    select k.ticket_id from public.cms_fd_tickets k left join public.cms_sla_signals s on s.ticket_id = k.ticket_id
    where (k.fd_created_at >= coalesce((select (value->>'since')::date from public.cms_sync_state where key = 'sla_settings'), '2026-10-01'::date) or not coalesce(k.is_final, false))
      and k.detail_synced_at is not null and (s.ticket_id is null or s.computed_at < k.detail_synced_at)
    order by k.fd_updated_at desc limit greatest(1, least(coalesce(p_limit, 400), 3000))
  ), sig as (
    select t.ticket_id, e.*
    from todo t cross join lateral (
      select max(v.occurred_at) filter (where v.event_type = 'note' and v.body_text ilike '%claim is completed in the doc%') as last_docs,
             max(v.occurred_at) filter (where v.event_type = 'note' and v.body_text ilike '%claim was approved and the member%') as approved,
             min(v.occurred_at) filter (where v.event_type = 'email_out') as first_out,
             min(v.occurred_at) filter (where v.event_type = 'email_out' and v.body_text ~* 'attached.{1,3}for.{1,3}the.{1,3}LOG.{1,3}we.{1,3}sent|dear.{1,3}insurance.{1,3}team') as log_sent,
             coalesce(bool_or(v.event_type = 'note' and v.body_text ilike '%higher than the Ulink Myanmar pre-approval limit%'), false) as over_limit,
             max(case when v.event_type = 'ticket_created' then substring(v.body_text from 'Type of patient\s+(Outpatient|Inpatient|Optical Care|Dental Care|Maternity|Personal Accident|Vaccination)') end) as patient_type,
             max(case when v.event_type = 'ticket_created' then substring(v.body_text from 'Appointment Date / Visit Date\s+([0-9]{1,2}/[0-9]{1,2}/20[0-9]{2})') end) as appt,
             max(case when v.event_type = 'ticket_created' then substring(v.body_text from 'Estimate Amount\s+([0-9][0-9,]*)') end) as est
      from public.cms_events v where v.ticket_id = t.ticket_id) e
  ), up as (
    insert into public.cms_sla_signals as s (ticket_id, computed_at, docs_at, approved_at, first_out_at, log_sent_at, over_limit, patient_type, appointment, estimate)
    select g.ticket_id, now(),
           -- When the documents were completed more than once, the clock runs from the last time before the approval.
           coalesce((select max(v.occurred_at) from public.cms_events v where v.ticket_id = g.ticket_id and g.approved is not null and v.event_type = 'note'
                       and v.occurred_at <= g.approved and v.body_text ilike '%claim is completed in the doc%'), g.last_docs),
           g.approved, g.first_out, g.log_sent, g.over_limit, g.patient_type,
           case when split_part(g.appt, '/', 1)::int between 1 and 12 and split_part(g.appt, '/', 2)::int between 1 and 31 then to_date(g.appt, 'MM/DD/YYYY') end,
           nullif(replace(g.est, ',', ''), '')::numeric
    from sig g
    on conflict (ticket_id) do update set computed_at = excluded.computed_at, docs_at = excluded.docs_at, approved_at = excluded.approved_at, first_out_at = excluded.first_out_at,
      log_sent_at = excluded.log_sent_at, over_limit = excluded.over_limit, patient_type = excluded.patient_type, appointment = excluded.appointment, estimate = excluded.estimate
    returning 1
  ) select count(*) into n from up;
  return n;
end $f$;

-- ---------- the clocks ----------
create or replace function public.cms_sla_clocks(p_insurer text default null, p_case uuid default null)
returns table (ticket_id bigint, case_id uuid, insurer_key text, clock text, rule_key text, started_at timestamptz, due_at timestamptz, stopped_at timestamptz, state text, hint text)
language sql stable set search_path to '' as $f$
  with t as (
    select k.ticket_id, k.case_id, k.insurer_key, k.ticket_type, k.ticket_role, k.status_label, coalesce(k.is_final, false) as fin, k.fd_created_at,
           case when coalesce(k.is_final, false) then coalesce(k.closed_at, k.resolved_at) end as ended,
           k.latest_incoming_at, k.latest_outgoing_at, k.custom_fields as cf, k.source_label, k.subject,
           s.docs_at, s.approved_at, s.first_out_at, s.log_sent_at, s.over_limit, s.patient_type, s.appointment,
           coalesce(nullif(case when regexp_replace(coalesce(k.custom_fields->>'cf_claim_amount', ''), '[^0-9.]', '', 'g') ~ '^[0-9]+(\.[0-9]+)?$' then regexp_replace(k.custom_fields->>'cf_claim_amount', '[^0-9.]', '', 'g')::numeric end, 0), nullif(s.estimate, 0)) as amount
    from public.cms_fd_tickets k join public.cms_sla_signals s on s.ticket_id = k.ticket_id
    where (p_insurer is null or k.insurer_key = p_insurer) and (p_case is null or k.case_id = p_case)
      and k.insurer_key in (select distinct r.insurer_key from public.cms_sla_rules r where r.active and r.insurer_key is not null)
      and k.status_label is distinct from 'JD2-Voided' and k.status_label is distinct from 'LOG Cancel' and k.status_label is distinct from 'Testing'
      and coalesce(k.ticket_type, '') not like 'P.Portal%' and coalesce(k.ticket_type, '') <> 'Testing' and coalesce(k.status_label, '') <> 'PPortal New Case'
      and not (coalesce((select value->'test_tickets' from public.cms_sync_state where key = 'write_settings'), '[]'::jsonb) @> to_jsonb(k.ticket_id))
  ), cs as (
    select t.case_id, bool_or(t.over_limit or t.ticket_role = 'noc') as over_limit from t where t.case_id is not null group by t.case_id
  ), c as (
    -- first reply: claims, complaints, and new emails nobody has given a type yet
    select t.ticket_id, t.case_id, t.insurer_key, 'ack'::text as clock, case t.insurer_key when 'jti' then 'jti_ack' else 'aya_ack' end as rule_key,
           t.fd_created_at as started_at, coalesce(t.first_out_at, t.ended) as stopped_at, false as paused, null::text as hint, t.fin
    from t where t.ticket_type in ('Claim Submission', 'Claim Resubmission', 'Bulk Claim Submission') or t.ticket_role = 'complaint' or (t.ticket_type is null and t.source_label = 'Email' and coalesce(t.subject, '') !~* '^\s*(re|fw|fwd|recall|undeliverable)\s*:|digest' and (t.patient_type is not null or t.subject ~* 'claim submission|submission of|^claim |inquiry|enquiry|request'))
    union all
    select t.ticket_id, t.case_id, t.insurer_key, 'processing',
           case when t.insurer_key = 'jti' then 'jti_processing'
                when t.status_label = 'ACS Pending Approval' then 'aya_processing_t10'
                when t.over_limit or coalesce(cs.over_limit, false) then 'aya_processing_t7'
                when t.patient_type in ('Outpatient', 'Optical Care', 'Dental Care', 'Vaccination') and t.amount <= 300000 then 'aya_processing_t3'
                else 'aya_processing_t4' end,
           t.docs_at, case when t.approved_at >= t.docs_at then t.approved_at else t.ended end,
           t.status_label in ('JD1-Pending Doc', 'JD1-Pending Provider', 'JD2/JD3-Req Doc', 'JD2-Request to Reupload'),
           case when t.insurer_key = 'aya_sompo' and not (t.over_limit or coalesce(cs.over_limit, false)) and (t.patient_type is null or t.amount is null) then 'Patient type or amount is not recorded, so the 4-day limit is used' end, t.fin
    from t left join cs on cs.case_id = t.case_id
    where t.ticket_type in ('Claim Submission', 'Claim Resubmission', 'Bulk Claim Submission') and t.docs_at is not null and t.status_label not in ('JD2-Rejected', 'JD3-Rejected')
    union all
    select t.ticket_id, t.case_id, t.insurer_key, 'settlement', case t.insurer_key when 'jti' then 'jti_settlement' else 'aya_settlement' end,
           t.approved_at,
           coalesce(case when t.cf->>'cf_transfer_date' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}' and left(t.cf->>'cf_transfer_date', 10)::date >= (t.approved_at at time zone 'Asia/Yangon')::date
                         then (left(t.cf->>'cf_transfer_date', 10)::date + time '12:00') at time zone 'Asia/Yangon' end, t.ended),
           false, case when t.cf->>'cf_transfer_date' ~ '^20' then null else 'No transfer date in Freshdesk, so the day the ticket closed is used' end, t.fin
    from t where t.approved_at is not null and t.ticket_type in ('Claim Submission', 'Claim Resubmission', 'Bulk Claim Submission')
    union all
    select t.ticket_id, t.case_id, t.insurer_key, 'complaint',
           case when t.insurer_key = 'aya_sompo' then 'aya_complaint' when n.noc_at is not null then 'jti_complaint_insurer' else 'jti_complaint' end,
           t.fd_created_at, case when t.insurer_key = 'aya_sompo' then least(t.ended, n.noc_at) else coalesce(t.first_out_at, t.ended) end,
           false, case when n.noc_at is not null then 'Passed to the insurer' end, t.fin
    from t left join lateral (select min(z.fd_created_at) as noc_at from public.cms_fd_tickets z where z.case_id = t.case_id and z.ticket_role = 'noc' and z.fd_created_at >= t.fd_created_at) n on true
    where t.ticket_role = 'complaint'
    union all
    select t.ticket_id, t.case_id, t.insurer_key, 'log',
           case when a.appt is not null and (a.appt::timestamp at time zone 'Asia/Yangon') < t.fd_created_at + interval '24 hours' then 'aya_log_6h' else 'aya_log_next_day' end,
           t.fd_created_at, coalesce(t.log_sent_at, t.ended),
           t.first_out_at is not null and t.latest_outgoing_at > coalesce(t.latest_incoming_at, t.fd_created_at),
           case when a.appt is null then 'Appointment date is not recorded, so the next-day limit is used' end, t.fin
    from t cross join lateral (select coalesce(t.appointment, case when t.cf->>'cf_treatment_date' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}' then left(t.cf->>'cf_treatment_date', 10)::date end) as appt) a
    where t.insurer_key = 'aya_sompo' and t.ticket_type = 'LOG' and t.source_label is distinct from 'Phone'
      and coalesce(t.subject, '') !~* '^\s*(re|fw|fwd|recall)\s*:|cancel' and (t.patient_type is not null or t.subject ~* 'log request|request.{0,30}\mlog\M|^for log')
  ), d as (
    select c.*, r.limit_working_days, r.limit_calendar_days, r.limit_hours,
      case when r.limit_hours is not null then c.started_at + make_interval(hours => r.limit_hours)
           when r.limit_calendar_days is not null then (((c.started_at at time zone 'Asia/Yangon')::date + r.limit_calendar_days + 1)::timestamp at time zone 'Asia/Yangon')
           else ((select min(e.day) from public.cms_sla_calendar e where e.seq = b.seq + r.limit_working_days) + 1)::timestamp at time zone 'Asia/Yangon' end as due_at
    from c join public.cms_sla_rules r on r.key = c.rule_key and r.active
    left join public.cms_sla_calendar b on b.day = (c.started_at at time zone 'Asia/Yangon')::date
    where c.started_at is not null
  )
  select d.ticket_id, d.case_id, d.insurer_key, d.clock, d.rule_key, d.started_at, d.due_at, d.stopped_at,
    case when d.stopped_at is not null then case when d.stopped_at < d.due_at then 'met' else 'late' end
         when d.paused then 'paused'
         when now() >= d.due_at then 'breached'
         when d.due_at - now() <= case when d.limit_hours is not null then interval '3 hours' when d.limit_calendar_days is not null then interval '8 hours' else interval '24 hours' end then 'soon'
         else 'ok' end, d.hint
  from d where d.due_at is not null and not (d.fin and d.stopped_at is null)
$f$;

-- ---------- what the dashboard reads ----------
CREATE OR REPLACE FUNCTION public.cms_api_sla(p_insurer text DEFAULT NULL::text, p_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare v_days int := greatest(1, least(coalesce(p_days, 30), 90)); r jsonb;
begin
  perform public.cms_sla_refresh(400);
  with q as materialized (select * from public.cms_sla_clocks(p_insurer, null)),
  win as (select * from q where q.stopped_at >= now() - make_interval(days => v_days)),
  o as (select * from q where q.state in ('breached', 'soon') )
  select jsonb_build_object('at', now(), 'days', v_days,
    'counts', jsonb_build_object('breached', (select count(*) from o where o.state = 'breached'), 'soon', (select count(*) from o where o.state = 'soon'),
       'ok', (select count(*) from q where q.state = 'ok'), 'paused', (select count(*) from q where q.state = 'paused'),
       'met', (select count(*) from win where win.state = 'met'), 'late', (select count(*) from win where win.state = 'late')),
    'rules', coalesce((select jsonb_agg(jsonb_build_object('key', u.key, 'insurer', i.name, 'insurer_key', u.insurer_key, 'clock', u.clock, 'name', u.name, 'text', u.description,
         'breached', coalesce(x.breached, 0), 'soon', coalesce(x.soon, 0), 'ok', coalesce(x.ok, 0), 'paused', coalesce(x.paused, 0), 'met', coalesce(y.met, 0), 'late', coalesce(y.late, 0), 'typical_days', y.typical) order by i.name, u.sort)
       from public.cms_sla_rules u join public.cms_insurers i on i.key = u.insurer_key
       left join (select q.rule_key, count(*) filter (where q.state = 'breached') breached, count(*) filter (where q.state = 'soon') soon, count(*) filter (where q.state = 'ok') ok, count(*) filter (where q.state = 'paused') paused from q group by q.rule_key) x on x.rule_key = u.key
       left join (select win.rule_key, count(*) filter (where win.state = 'met') met, count(*) filter (where win.state = 'late') late,
                    round((percentile_cont(0.5) within group (order by extract(epoch from win.stopped_at - win.started_at) / 86400))::numeric, 1) typical from win group by win.rule_key) y on y.rule_key = u.key
       where u.active and (p_insurer is null or u.insurer_key = p_insurer)), '[]'::jsonb),
    'weeks', coalesce((select jsonb_agg(jsonb_build_object('week', z.w, 'met', z.met, 'late', z.late) order by z.w) from (
       select date_trunc('week', q.stopped_at at time zone 'Asia/Yangon')::date w, count(*) filter (where q.state = 'met') met, count(*) filter (where q.state = 'late') late
       from q where q.stopped_at >= date_trunc('week', now()) - interval '7 weeks' group by 1) z), '[]'::jsonb),
    'open', coalesce((select jsonb_agg(jsonb_build_object('ticket_id', p.ticket_id, 'case_id', p.case_id, 'insurer', i.name, 'member_name', c.ai_member, 'claim_id', c.claim_id, 'status', k.status_label,
         'clock', p.clock, 'rule', u.name, 'state', p.state, 'started_at', p.started_at, 'due_at', p.due_at, 'hint', p.hint) order by p.rn)
       from (select o.*, row_number() over (order by (o.state = 'soon') desc, case when o.state = 'soon' then o.due_at end, o.due_at desc) rn from o) p
       join public.cms_fd_tickets k on k.ticket_id = p.ticket_id join public.cms_sla_rules u on u.key = p.rule_key join public.cms_insurers i on i.key = p.insurer_key
       left join public.cms_cases c on c.id = p.case_id where p.rn <= 300), '[]'::jsonb)) into r;
  return r;
end $function$
;

CREATE OR REPLACE FUNCTION public.cms_api_sla_case(p_case uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select coalesce(jsonb_agg(jsonb_build_object('ticket_id', q.ticket_id, 'clock', q.clock, 'rule', u.name, 'text', u.description, 'state', q.state, 'started_at', q.started_at, 'due_at', q.due_at, 'stopped_at', q.stopped_at, 'hint', q.hint)
           order by (q.state in ('breached', 'soon')) desc, q.started_at desc), '[]'::jsonb)
  from public.cms_sla_clocks(null, p_case) q join public.cms_sla_rules u on u.key = q.rule_key
$function$
;

revoke execute on function public.cms_sla_refresh(int), public.cms_sla_rebuild_calendar(), public.cms_sla_clocks(text, uuid), public.cms_api_sla(text, int), public.cms_api_sla_case(uuid) from public, anon, authenticated;
grant execute on function public.cms_sla_refresh(int), public.cms_sla_rebuild_calendar(), public.cms_sla_clocks(text, uuid), public.cms_api_sla(text, int), public.cms_api_sla_case(uuid) to service_role;
