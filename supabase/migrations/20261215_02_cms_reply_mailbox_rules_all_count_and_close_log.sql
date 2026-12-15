-- 15 Dec 2026
-- 1. Reply mailbox rules per insurer. Freshdesk does not record a mailbox on tickets the team creates by hand
--    (source "Phone"), and some AYA SOMPO complaints arrive on the Ulink claims mailbox. In both cases the team
--    replies from the insurer's own address. The rule below is what the team's replies show:
--      AYA SOMPO: ayahealthinfo@ayasompo.com, except NOC tickets, which go from ygn.noc@ulinkassist.com.
--      JTI:       claims@ulinkmyanmar.com.
--    The Worker only ever sends from an address in "allowed" for that insurer, and the footer follows the insurer.
update public.cms_sync_state s
   set value = jsonb_set(s.value, '{mailboxes}', jsonb_build_object(
         'aya_sompo', jsonb_build_object(
            'allowed', jsonb_build_array('ayahealthinfo@ayasompo.com', 'ygn.noc@ulinkassist.com'),
            'default', 'ayahealthinfo@ayasompo.com',
            'by_type', jsonb_build_object('NOC', 'ygn.noc@ulinkassist.com'),
            'footer', s.value->'footers'->>'ayahealthinfo@ayasompo.com'),
         'jti', jsonb_build_object(
            'allowed', jsonb_build_array('claims@ulinkmyanmar.com'),
            'default', 'claims@ulinkmyanmar.com',
            'by_type', '{}'::jsonb,
            'footer', s.value->'footers'->>'claims@ulinkmyanmar.com')), true),
       updated_at = now()
 where s.key = 'write_settings';

-- Called by the Worker from update 20 on.
create or replace function public.cms_api_write_check_v2(p_ticket bigint, p_actor text, p_role text)
returns jsonb language sql stable set search_path to '' as $function$
  with s as (select value from public.cms_sync_state where key = 'write_settings'),
  k as (select ticket_id, case_id, status_code, status_label, insurer_key, ticket_type, is_final from public.cms_fd_tickets where ticket_id = p_ticket)
  select jsonb_build_object(
    'allowed', case
        when (select value->'test_tickets' from s) @> to_jsonb(p_ticket) then p_role = 'admin'
        when coalesce((select (value->>'enabled')::boolean from s), false) then exists (select 1 from k)
        else false end,
    'test', coalesce((select value->'test_tickets' from s) @> to_jsonb(p_ticket), false),
    'enabled', coalesce((select (value->>'enabled')::boolean from s), false),
    'in_cms', exists (select 1 from k),
    'case_id', (select case_id from k),
    'status_code', (select status_code from k),
    'insurer_key', (select insurer_key from k),
    'ticket_type', (select ticket_type from k),
    'mailbox_rule', (select value->'mailboxes'->(select insurer_key from k) from s),
    'reply_agent_email', (select value->>'reply_agent_email' from s),
    'closed_status', coalesce((select (value->>'closed_status')::int from s), 5),
    'footers', coalesce((select value->'footers' from s), '{}'::jsonb),
    'statuses', (select jsonb_agg(jsonb_build_object('code', status_code, 'label', status_label) order by status_label)
                   from (select status_code, max(status_label) as status_label from public.cms_fd_tickets
                          where status_code is not null and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)
                          group by status_code having count(*) >= 3) q))
$function$;

revoke all on function public.cms_api_write_check_v2(bigint, text, text) from public, anon, authenticated;
grant execute on function public.cms_api_write_check_v2(bigint, text, text) to service_role;

-- 2. The summary also counts every case, so "All cases" can show a number in the menu.
create or replace function public.cms_api_summary(p_insurer text default null::text)
returns jsonb language sql stable set search_path to '' as $function$
  select jsonb_build_object(
    'all', count(*),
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
$function$;

-- 3. Automatic closing: a ticket the runner has just closed is not offered again while the CMS copy catches up,
--    so the log no longer shows a "not closed" line for a ticket that was in fact closed a minute earlier.
create or replace function public.cms_auto_close_next()
returns table(ticket_id bigint, third_reminder_at timestamp with time zone, days_since numeric, days_rule integer, from_status integer, to_status integer)
language sql stable set search_path to '' as $function$
  with s as (select value from public.cms_sync_state where key = 'write_settings')
  select d.ticket_id, d.third_reminder_at, d.days_since,
         coalesce((select (value->'auto_close'->>'days_after_third_reminder')::int from s), 7),
         coalesce((select (value->'auto_close'->>'status_code')::int from s), 23),
         coalesce((select (value->>'closed_status')::int from s), 5)
  from public.cms_auto_close_candidates(null) d
  where coalesce((select (value->>'enabled')::boolean from s), false)
    and coalesce((select (value->'auto_close'->>'enabled')::boolean from s), false)
    and (coalesce((select (value->'auto_close'->>'run_now')::boolean from s), false)
         or (extract(hour from now() at time zone 'Asia/Yangon') = 10 and extract(isodow from now() at time zone 'Asia/Yangon') between 1 and 5))
    and d.can_close
    and not exists (select 1 from public.cms_fd_writes w where w.ticket_id = d.ticket_id and w.action = 'status' and w.actor = 'Automatic closing'
                     and ((not w.ok and w.at > now() - interval '20 hours') or (w.ok and w.at > now() - interval '6 hours')))
  order by d.third_reminder_at
  limit coalesce((select (value->'auto_close'->>'batch')::int from s), 25)
$function$;

-- 4. The older name stays for the Worker before update 20. That Worker answers from the mailbox the ticket arrived
--    on, and some AYA SOMPO complaint and enquiry tickets arrive on the Ulink claims mailbox, so the older check
--    refuses those tickets. It can be dropped once no older Worker is running.
create or replace function public.cms_api_write_check(p_ticket bigint, p_actor text, p_role text)
returns jsonb language sql stable set search_path to '' as $function$
  with s as (select value from public.cms_sync_state where key = 'write_settings'),
  k as (select ticket_id, case_id, status_code, status_label, insurer_key, ticket_role, ticket_type, is_final from public.cms_fd_tickets where ticket_id = p_ticket)
  select jsonb_build_object(
    'allowed', case
        when (select value->'test_tickets' from s) @> to_jsonb(p_ticket) then p_role = 'admin'
        when exists (select 1 from k where insurer_key = 'aya_sompo' and ticket_role in ('complaint', 'other') and coalesce(ticket_type, '') <> 'Close Case Review') then false
        when coalesce((select (value->>'enabled')::boolean from s), false) then exists (select 1 from k)
        else false end,
    'test', coalesce((select value->'test_tickets' from s) @> to_jsonb(p_ticket), false),
    'enabled', coalesce((select (value->>'enabled')::boolean from s), false),
    'in_cms', exists (select 1 from k),
    'case_id', (select case_id from k),
    'status_code', (select status_code from k),
    'reply_agent_email', (select value->>'reply_agent_email' from s),
    'closed_status', coalesce((select (value->>'closed_status')::int from s), 5),
    'footers', coalesce((select value->'footers' from s), '{}'::jsonb),
    'statuses', (select jsonb_agg(jsonb_build_object('code', status_code, 'label', status_label) order by status_label)
                   from (select status_code, max(status_label) as status_label from public.cms_fd_tickets
                          where status_code is not null and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)
                          group by status_code having count(*) >= 3) q))
$function$;
