-- Myanmar CMS, 11 Dec 2026. Final state of the changes applied that day under the migration names
-- cms_fast_lists_and_last_message, cms_api_cases_fast, cms_live_stage_and_close_consistency,
-- cms_brief_retry_and_quiet_cases and cms_case_drift_guard.
-- One-off backfill statements that were run with them are left out; they are described at the end.

-- 1. What the lists need is kept on the case row, so a list never reads the briefs.
alter table public.cms_cases
  add column if not exists last_in_at timestamptz,
  add column if not exists last_out_at timestamptz,
  add column if not exists ai_member text,
  add column if not exists ai_attention text,
  add column if not exists ai_reason text,
  add column if not exists ai_waiting_on text,
  add column if not exists ai_latest text,
  add column if not exists ai_can_close boolean not null default false,
  add column if not exists ai_close_reason text;

create or replace function public.cms_case_member(p_stored text, p_overview jsonb) returns text
language sql immutable set search_path to '' as $$
  select coalesce(
    (select case when n ~ '[A-Za-zက-႟]{3}' and n !~* '^(not recorded|not stated|unknown|n/?a|none|nil)\M' then n end
       from (select nullif(btrim(p_overview->'overview'->>'member_name'), '') as n) x),
    case when p_stored ~ '[A-Za-zက-႟]{3}' and p_stored !~* '^(claim|claims|ayas?|aya sompo|ulink|uam|admin|support|info|hr|noc|ygn)\M' then p_stored end)
$$;

-- A case that needs action now is never also "ready to close".
create or replace function public.cms_cases_ai_sync() returns trigger
language plpgsql set search_path to '' as $$
begin
  if tg_table_name = 'cms_ai_chronology' then
    if new.status = 'ready' and new.overview is not null then
      update public.cms_cases c set
        ai_member = public.cms_case_member(c.member_name, new.overview),
        ai_attention = case when new.overview->'overview'->'attention'->>'level' in ('high', 'medium', 'low') then new.overview->'overview'->'attention'->>'level' end,
        ai_reason = left(new.overview->'overview'->'attention'->>'reason', 400),
        ai_can_close = coalesce((new.overview->'overview'->'ready_to_close'->>'ready') = 'true', false)
                       and coalesce(new.overview->'overview'->'attention'->>'level', '') <> 'high',
        ai_close_reason = left(new.overview->'overview'->'ready_to_close'->>'reason', 400)
      where c.id = new.case_id;
    end if;
  else
    update public.cms_cases c set
      ai_waiting_on = case when new.pending_items->'pending'->>'waiting_on' in ('ulink', 'member', 'provider', 'insurer', 'none') then new.pending_items->'pending'->>'waiting_on' end,
      ai_latest = left(new.latest_update, 300)
    where c.id = new.case_id;
  end if;
  return new;
end
$$;
drop trigger if exists cms_ai_chronology_sync_trg on public.cms_ai_chronology;
create trigger cms_ai_chronology_sync_trg after insert or update on public.cms_ai_chronology
  for each row execute function public.cms_cases_ai_sync();
drop trigger if exists cms_ai_guidance_sync_trg on public.cms_ai_guidance;
create trigger cms_ai_guidance_sync_trg after insert on public.cms_ai_guidance
  for each row execute function public.cms_cases_ai_sync();

-- 2. The stage shown for a case comes from the ticket still being worked on; last message in and out are recorded.
create or replace function public.cms_refresh_case(p_case uuid) returns void
language sql set search_path to '' as $$
  update public.cms_cases c set
    needs_reply = coalesce(a.needs_reply, false),
    status = case when a.all_final then 'closed' else 'open' end,
    opened_at = a.opened_at,
    last_activity_at = a.last_activity,
    closed_at = case when a.all_final then a.last_activity else null end,
    has_complaint = coalesce(a.has_complaint, false),
    ticket_count = a.n, ticket_ids = coalesce(a.ids, '{}'), roles = coalesce(a.roles, '{}'),
    status_label = a.status_label, stage = a.stage, ticket_type = a.ticket_type, subject = a.subject,
    overdue = coalesce(a.overdue, false), unlinked = coalesce(a.unlinked, false), conflict = coalesce(a.conflict, false),
    last_in_at = a.last_in, last_out_at = a.last_out,
    ai_member = coalesce(c.ai_member, public.cms_case_member(c.member_name, null)),
    updated_at = now()
  from (
    select bool_or(k.needs_reply and not k.is_final) as needs_reply, bool_and(k.is_final) as all_final,
           min(k.fd_created_at) as opened_at, max(k.fd_updated_at) as last_activity,
           bool_or(k.ticket_role = 'complaint') as has_complaint,
           count(*)::int as n, array_agg(k.ticket_id order by k.fd_created_at) as ids, array_agg(distinct k.ticket_role) as roles,
           (array_agg(k.status_label order by (not k.is_final) desc, (k.ticket_role = 'primary') desc, k.fd_updated_at desc))[1] as status_label,
           (array_agg(k.stage order by (not k.is_final) desc, (k.ticket_role = 'primary') desc, k.fd_updated_at desc))[1] as stage,
           (array_agg(k.ticket_type order by (k.ticket_role = 'primary') desc, k.fd_updated_at desc))[1] as ticket_type,
           (array_agg(k.subject order by (k.ticket_role = 'primary') desc, k.fd_updated_at desc))[1] as subject,
           bool_or(k.is_overdue_marker and not k.is_final) as overdue,
           bool_and(k.link_status = 'unlinked') as unlinked,
           bool_or(k.link_status = 'conflict') as conflict,
           max(coalesce(k.latest_incoming_at, case when k.source_label <> 'Outbound Email' then k.fd_created_at end)) as last_in,
           max(k.latest_outgoing_at) as last_out
    from public.cms_fd_tickets k where k.case_id = p_case
  ) a
  where c.id = p_case
$$;

create index if not exists cms_cases_open_idx on public.cms_cases (last_activity_at desc) where status = 'open';
create index if not exists cms_cases_activity_idx on public.cms_cases (last_activity_at desc);
create index if not exists cms_cases_tickets_gin on public.cms_cases using gin (ticket_ids);
create index if not exists cms_cases_search_trgm on public.cms_cases using gin (
  (coalesce(ai_member, '') || ' ' || coalesce(member_name, '') || ' ' || coalesce(claim_id, '') || ' ' || coalesce(case_ref, '') || ' ' || coalesce(policy_no, '') || ' ' || coalesce(subject, '') || ' ' || coalesce(member_phone, '')) extensions.gin_trgm_ops);

-- 3. A brief that failed is tried again after two hours instead of staying failed.
create or replace function public.cms_ai_next(p_limit integer default 4)
returns table(case_id uuid, fingerprint text, model text, messages jsonb)
language sql set search_path to '' as $function$
  with settings as (select value from public.cms_sync_state where key = 'ai_settings'),
  cand as (
    select c.id, public.cms_case_fingerprint(c.id) as fp, a.source_fingerprint, a.status as a_status, a.requested_at, c.needs_reply, c.last_activity_at,
           (a.case_id is null or a.overview is null) as never_briefed,
           (a.status = 'failed' and a.generated_at < now() - interval '2 hours') as retry
    from public.cms_cases c left join public.cms_ai_chronology a on a.case_id = c.id
    where coalesce((select (value->>'enabled')::boolean from settings), true)
      and (c.status = 'open' or a.status = 'requested' or (a.status = 'failed' and a.generated_at < now() - interval '2 hours'))
      and exists (select 1 from public.cms_events e where e.case_id = c.id)
  )
  select cand.id, cand.fp, (select value->>'model' from settings),
         jsonb_build_array(jsonb_build_object('role', 'system', 'content', public.cms_ai_system_prompt()),
                           jsonb_build_object('role', 'user', 'content', public.cms_ai_payload(cand.id)::text))
  from cand
  where cand.a_status = 'requested' or cand.source_fingerprint is distinct from cand.fp or cand.retry
  order by (cand.a_status = 'requested') desc nulls last, cand.requested_at nulls last, cand.never_briefed desc, cand.last_activity_at desc nulls last
  limit greatest(1, least(coalesce(p_limit, 4), 12))
$function$;

-- 4. The list and its counts read only cms_cases. Tab may carry an order, for example 'turn:waiting'.
create or replace function public.cms_api_cases(p_insurer text default null, p_tab text default 'open', p_q text default null, p_limit int default 50, p_offset int default 0)
returns jsonb language sql stable set search_path to '' as $$
  with a as (select split_part(coalesce(nullif(p_tab, ''), 'open'), ':', 1) as tab,
                    split_part(coalesce(nullif(p_tab, ''), 'open'), ':', 2) as sort,
                    nullif(btrim(p_q), '') as q),
  base as (
    select c.*, (case when c.ai_attention = 'high' and c.ai_waiting_on in ('member', 'provider', 'insurer', 'none') then 'medium' else c.ai_attention end) as att
    from public.cms_cases c cross join a
    where (p_insurer is null or c.insurer_key = p_insurer)
      and (a.q is null
           or (coalesce(c.ai_member, '') || ' ' || coalesce(c.member_name, '') || ' ' || coalesce(c.claim_id, '') || ' ' || coalesce(c.case_ref, '') || ' ' || coalesce(c.policy_no, '') || ' ' || coalesce(c.subject, '') || ' ' || coalesce(c.member_phone, '')) ilike '%' || a.q || '%'
           or (case when a.q ~ '^[0-9]{4,12}$' then c.ticket_ids @> array[a.q::bigint] else false end))
  ),
  filtered as (
    select b.* from base b cross join a
    where case a.tab
            when 'open' then b.status = 'open'
            when 'act' then b.status = 'open' and b.att = 'high'
            when 'turn' then b.status = 'open' and b.ai_waiting_on = 'ulink'
            when 'close' then b.status = 'open' and b.ai_can_close
            when 'stale' then b.status = 'open' and b.last_activity_at < now() - interval '60 days'
            when 'needs_reply' then b.needs_reply
            when 'complaints' then b.has_complaint and b.status = 'open'
            when 'unlinked' then b.status = 'open' and public.cms_has_link_work(b.id, b.ticket_ids, b.conflict)
            when 'overdue' then b.overdue
            when 'closed' then b.status = 'closed'
            else true end
  ),
  page as (
    select f.*, row_number() over (
             order by case when a.sort = 'waiting' or a.tab = 'stale' then f.last_in_at end asc nulls last,
                      case when a.sort <> 'waiting' and a.tab in ('open', 'act', 'turn', 'complaints') and f.status = 'open'
                           then case f.att when 'high' then 0 when 'medium' then 1 else 2 end else 0 end,
                      f.last_activity_at desc nulls last) as rn
    from filtered f cross join a
    order by rn
    limit greatest(1, least(coalesce(p_limit, 50), 200)) offset greatest(0, coalesce(p_offset, 0))
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'case_ref', p.case_ref, 'insurer_key', p.insurer_key,
        'insurer', (select i.name from public.cms_insurers i where i.key = p.insurer_key),
        'member_name', p.ai_member, 'claim_id', p.claim_id, 'policy_no', p.policy_no, 'status', p.status,
        'needs_reply', p.needs_reply, 'has_complaint', p.has_complaint, 'opened_at', p.opened_at, 'last_activity_at', p.last_activity_at,
        'last_in_at', p.last_in_at, 'last_out_at', p.last_out_at,
        'ticket_count', p.ticket_count, 'ticket_ids', p.ticket_ids, 'roles', p.roles, 'status_label', p.status_label, 'stage', p.stage,
        'ticket_type', p.ticket_type, 'subject', p.subject, 'overdue', p.overdue, 'unlinked', p.unlinked, 'conflict', p.conflict,
        'attention', p.att, 'attention_reason', p.ai_reason, 'waiting_on', p.ai_waiting_on, 'can_close', p.ai_can_close and p.status = 'open', 'close_reason', p.ai_close_reason,
        'suggestions', (select count(*) from public.cms_link_suggestions s where s.status = 'pending' and (s.case_id = p.id or s.ticket_id = any(p.ticket_ids))),
        'latest', p.ai_latest
      ) order by p.rn) from page p), '[]'::jsonb));
$$;

create or replace function public.cms_api_summary(p_insurer text default null)
returns jsonb language sql stable set search_path to '' as $$
  select jsonb_build_object(
    'open', count(*) filter (where c.status = 'open'),
    'act', count(*) filter (where c.status = 'open' and c.ai_attention = 'high' and coalesce(c.ai_waiting_on, 'ulink') = 'ulink'),
    'turn', count(*) filter (where c.status = 'open' and c.ai_waiting_on = 'ulink'),
    'close', count(*) filter (where c.status = 'open' and c.ai_can_close),
    'stale', count(*) filter (where c.status = 'open' and c.last_activity_at < now() - interval '60 days'),
    'needs_reply', count(*) filter (where c.needs_reply),
    'complaints', count(*) filter (where c.has_complaint and c.status = 'open'),
    'unlinked', count(*) filter (where c.status = 'open' and public.cms_has_link_work(c.id, c.ticket_ids, c.conflict)),
    'overdue', count(*) filter (where c.overdue),
    'closed', count(*) filter (where c.status = 'closed'),
    'insurers', (select jsonb_agg(jsonb_build_object('key', key, 'name', name) order by name) from public.cms_insurers where sync_enabled),
    'sync', (select jsonb_build_object(
        'synced_up_to', (select value->>'updated_since' from public.cms_sync_state where key = 'fd_tickets'),
        'last_run', (select updated_at from public.cms_sync_state where key = 'fd_tickets'),
        'tickets', (select count(*) from public.cms_fd_tickets),
        'waiting_for_detail', (select count(*) from public.cms_fd_tickets where detail_synced_at is null or detail_synced_at < fd_updated_at),
        'briefs_pending', (select count(*) from public.cms_cases x left join public.cms_ai_chronology y on y.case_id = x.id
                            where x.status = 'open' and (y.case_id is null or y.status <> 'ready')),
        'older', (select value from public.cms_sync_state where key = 'fd_backfill'))))
  from public.cms_cases c
  where p_insurer is null or c.insurer_key = p_insurer
$$;

-- 5. Safety net (NOT YET APPLIED on 11 Dec: the approval prompt timed out). When a ticket moves to another case
-- or changes between open and final, both cases are recounted. Fires only on those two changes.
create or replace function public.cms_fd_ticket_case_guard() returns trigger
language plpgsql set search_path to '' as $$
begin
  if new.case_id is not null then perform public.cms_refresh_case(new.case_id); end if;
  if old.case_id is not null and old.case_id is distinct from new.case_id
     and exists (select 1 from public.cms_fd_tickets k where k.case_id = old.case_id) then
    perform public.cms_refresh_case(old.case_id);
  end if;
  return null;
end
$$;
revoke all on function public.cms_fd_ticket_case_guard() from public, anon, authenticated;
drop trigger if exists cms_fd_ticket_case_guard_trg on public.cms_fd_tickets;
create trigger cms_fd_ticket_case_guard_trg after update of case_id, is_final on public.cms_fd_tickets
  for each row when (old.case_id is distinct from new.case_id or old.is_final is distinct from new.is_final)
  execute function public.cms_fd_ticket_case_guard();

-- One-off statements run on 11 Dec and not repeated here: backfill of the new cms_cases columns from
-- cms_ai_chronology / cms_ai_guidance / cms_fd_tickets; clearing source_fingerprint on failed briefs so they
-- were retried; setting ai_can_close false where attention was high; cms_refresh_case on drifted cases.
