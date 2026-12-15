-- 15 Dec 2026. Same rule and same result as before. The third-reminder notes are now looked up only for tickets
-- still waiting for documents, instead of across every note in the system (about 1.5 s down to a few milliseconds).
-- The fifth field Freshdesk needs before closing (Dental or Vision) is part of the check; it is never filled in automatically.
create or replace function public.cms_auto_close_candidates(p_days integer default null::integer)
returns table(ticket_id bigint, case_id uuid, insurer_key text, third_reminder_at timestamp with time zone, days_since numeric, can_close boolean, missing text)
language sql stable set search_path to '' as $function$
  with s as (select coalesce(p_days, (value->'auto_close'->>'days_after_third_reminder')::int, 7) as days,
                    coalesce((value->'auto_close'->>'status_code')::int, 23) as status_code
               from public.cms_sync_state where key = 'write_settings'),
  w as (select k.* from public.cms_fd_tickets k, s where not k.is_final and k.status_code = s.status_code),
  r3 as (select e.ticket_id, min(e.occurred_at) as at from public.cms_events e join w on w.ticket_id = e.ticket_id
          where e.event_type = 'note' and e.body_text ~* '^\W*dear[^,]{0,30},\W*third reminder' group by 1)
  select k.ticket_id, k.case_id, k.insurer_key, r3.at, round((extract(epoch from (now() - r3.at)) / 86400.0)::numeric, 1),
         m.missing = '', nullif(m.missing, '')
  from r3 join w k on k.ticket_id = r3.ticket_id cross join s
  cross join lateral (select concat_ws(', ',
      case when nullif(btrim(coalesce(k.custom_fields->>'cf_policy_number', '')), '') is null then 'Policy Number' end,
      case when nullif(btrim(coalesce(k.custom_fields->>'cf_no_of_documents', '')), '') is null then 'No. of Documents' end,
      case when nullif(btrim(coalesce(k.custom_fields->>'cf_claim_submitted_date', '')), '') is null then 'Claim Submitted Date' end,
      case when nullif(btrim(coalesce(k.custom_fields->>'cf_console_barcode', '')), '') is null then 'Console Barcode' end,
      case when coalesce(k.custom_fields->>'cf_dental_or_vision', '') not in ('Dental Claim', 'Vision Claim', 'None') then 'Dental or Vision' end) as missing) m
  where r3.at < now() - make_interval(days => s.days)
    and not exists (select 1 from public.cms_events e where e.ticket_id = k.ticket_id and e.event_type = 'email_in' and e.occurred_at > r3.at)
  order by r3.at
$function$;
