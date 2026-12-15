-- 13 to 14 Dec 2026, copied from the live database on 15 Dec.
-- Test-ticket bookkeeping, the "Due to close" and "Sent from the CMS" pages, and the automatic-closing log line.
-- Not in this folder yet (live only): cms_extract_refs and cms_link_candidates as changed on 13 Dec.

create or replace function public.cms_api_write_test(p_action text, p_ticket bigint default null::bigint, p_email text default null::text)
returns jsonb language plpgsql set search_path to '' as $function$
declare s jsonb := (select value from public.cms_sync_state where key = 'write_settings');
begin
  if p_action = 'email_ok' then
    return jsonb_build_object('ok', coalesce(s->'test_emails', '[]'::jsonb) @> to_jsonb(lower(p_email)), 'reply_agent_email', s->>'reply_agent_email');
  elsif p_action = 'add' and p_ticket is not null then
    update public.cms_sync_state set value = jsonb_set(value, '{test_tickets}', (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from jsonb_array_elements(coalesce(value->'test_tickets', '[]'::jsonb) || to_jsonb(p_ticket)) x)), updated_at = now()
     where key = 'write_settings';
    return jsonb_build_object('ok', true);
  elsif p_action = 'remove' and p_ticket is not null then
    update public.cms_sync_state set value = jsonb_set(value, '{test_tickets}', (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements(coalesce(value->'test_tickets', '[]'::jsonb)) x where x <> to_jsonb(p_ticket))), updated_at = now()
     where key = 'write_settings';
    return jsonb_build_object('ok', true);
  end if;
  return jsonb_build_object('ok', false);
end
$function$;

create or replace function public.cms_api_writes(p_limit integer default 100)
returns jsonb language sql stable set search_path to '' as $function$
  select jsonb_build_object('rows', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
    select jsonb_build_object('id', w.id, 'at', w.at, 'actor', w.actor,
             'actor_name', (select a.display_name from public.agents a where lower(a.email) = lower(w.actor) limit 1),
             'ticket_id', w.ticket_id, 'case_id', (select k.case_id from public.cms_fd_tickets k where k.ticket_id = w.ticket_id),
             'action', w.action, 'ok', w.ok, 'error', w.error,
             'to', w.detail->>'to', 'from', w.detail->>'from', 'files', jsonb_array_length(coalesce(w.detail->'files', '[]'::jsonb)),
             'status', (select max(k2.status_label) from public.cms_fd_tickets k2 where k2.status_code = (w.detail->>'status')::int)) as x
    from public.cms_fd_writes w order by w.at desc limit greatest(1, least(coalesce(p_limit, 100), 300))) q), '[]'::jsonb))
$function$;

create or replace function public.cms_auto_close_log(p_ticket bigint, p_ok boolean, p_error text default null::text, p_skipped text default null::text)
returns jsonb language sql set search_path to '' as $function$
  insert into public.cms_fd_writes (actor, ticket_id, action, detail, ok, error)
  values ('Automatic closing', p_ticket, 'status',
          jsonb_build_object('status', 5, 'automatic', true, 'rule', 'third reminder, no reply', 'skipped', p_skipped), p_ok, left(coalesce(p_error, p_skipped), 500))
  returning jsonb_build_object('ok', true, 'id', id)
$function$;

create or replace function public.cms_api_due_to_close()
returns jsonb language sql stable set search_path to '' as $function$
  select jsonb_build_object(
    'days', coalesce((select (value->'auto_close'->>'days_after_third_reminder')::int from public.cms_sync_state where key = 'write_settings'), 7),
    'automatic', coalesce((select (value->'auto_close'->>'enabled')::boolean from public.cms_sync_state where key = 'write_settings'), false),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
        'ticket_id', d.ticket_id, 'case_id', d.case_id, 'insurer', (select i.name from public.cms_insurers i where i.key = d.insurer_key),
        'member_name', c.ai_member, 'claim_id', c.claim_id, 'third_reminder_at', d.third_reminder_at, 'days_since', d.days_since,
        'can_close', d.can_close, 'missing', d.missing) order by d.third_reminder_at)
      from public.cms_auto_close_candidates(null) d left join public.cms_cases c on c.id = d.case_id), '[]'::jsonb))
$function$;

revoke all on function public.cms_api_write_test(text, bigint, text), public.cms_api_writes(integer), public.cms_auto_close_log(bigint, boolean, text, text), public.cms_api_due_to_close() from public, anon, authenticated;
grant execute on function public.cms_api_write_test(text, bigint, text), public.cms_api_writes(integer), public.cms_auto_close_log(bigint, boolean, text, text), public.cms_api_due_to_close() to service_role;
