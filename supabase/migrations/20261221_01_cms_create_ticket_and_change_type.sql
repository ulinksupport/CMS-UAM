-- 21 Dec 2026. New ticket from the CMS (for something that reached the team by phone or Viber) and changing a ticket's type.
-- Both stay off for real work until tested live on a test ticket (write_settings.create_enabled, type_enabled).
-- Findings behind the design (read from MyanmarDB, no member data):
--   * Tickets with source "Phone" are made by the Request LOG form and the insurer's feed, not typed by the team,
--     so a short form is enough for the few tickets a person starts.
--   * Every ticket is assigned to the one shared agent, so assigning is not part of the team's work.
alter table public.cms_fd_writes drop constraint cms_fd_writes_action_check;
alter table public.cms_fd_writes add constraint cms_fd_writes_action_check check (action = any (array['reply', 'status', 'note', 'fields', 'create', 'type', 'delete_test', 'create_test']));

update public.cms_sync_state set value = value || jsonb_build_object('create_enabled', coalesce(value->'create_enabled', 'false'::jsonb), 'type_enabled', coalesce(value->'type_enabled', 'false'::jsonb)), updated_at = now()
 where key = 'write_settings';

create or replace function public.cms_ticket_types(p_insurer text)
returns jsonb language sql stable set search_path to '' as $function$
  select coalesce(jsonb_agg(q.ticket_type order by q.n desc), '[]'::jsonb)
    from (select k.ticket_type, count(*) n from public.cms_fd_tickets k
           where k.insurer_key = p_insurer and k.ticket_type is not null and k.ticket_type not like 'P.Portal%' and k.ticket_type not in ('Testing', 'Voided')
           group by 1 having count(*) >= 3) q
$function$;

create or replace function public.cms_api_create_check(p_actor text, p_role text, p_email text default null)
returns jsonb language sql stable set search_path to '' as $function$
  with s as (select value from public.cms_sync_state where key = 'write_settings'),
  t as (select coalesce((select value->'test_emails' from s), '[]'::jsonb) @> to_jsonb(lower(coalesce(p_email, ''))) as is_test)
  select jsonb_build_object(
    'enabled', coalesce((select (value->>'enabled')::boolean from s), false) and coalesce((select (value->>'create_enabled')::boolean from s), false),
    'test', (select is_test from t) and p_role = 'admin',
    'allowed', (coalesce((select (value->>'enabled')::boolean from s), false) and coalesce((select (value->>'create_enabled')::boolean from s), false))
               or ((select is_test from t) and p_role = 'admin'),
    'insurers', (select jsonb_agg(jsonb_build_object('key', i.key, 'name', i.name, 'group_id', i.fd_group_id, 'types', public.cms_ticket_types(i.key)) order by i.name)
                   from public.cms_insurers i where i.sync_enabled))
$function$;

create or replace function public.cms_api_ticket_created(p_ticket bigint, p_case uuid, p_actor text)
returns jsonb language plpgsql set search_path to '' as $function$
begin
  if p_case is null or not exists (select 1 from public.cms_cases where id = p_case) then return jsonb_build_object('ok', true, 'linked', false); end if;
  insert into public.cms_case_links (case_id, target_type, target_id, method, status, match_signal, reason, linked_by)
  values (p_case, 'fd_ticket', p_ticket::text, 'manual', 'linked', 'manual', 'Created from this case in the CMS', p_actor)
  on conflict (case_id, target_type, target_id) do update set method = 'manual', status = 'linked', linked_by = p_actor, linked_at = now(), unlinked_by = null, unlinked_at = null;
  insert into public.cms_audit_log (actor, action, case_id, target, detail) values (p_actor, 'create_ticket', p_case, p_ticket::text, jsonb_build_object('from', 'cms'));
  return jsonb_build_object('ok', true, 'linked', true);
end
$function$;

revoke all on function public.cms_ticket_types(text), public.cms_api_create_check(text, text, text), public.cms_api_ticket_created(bigint, uuid, text) from public, anon, authenticated;
grant execute on function public.cms_ticket_types(text), public.cms_api_create_check(text, text, text), public.cms_api_ticket_created(bigint, uuid, text) to service_role;

do $do$
declare d text; n text;
begin
  d := pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure);
  if position('''type_change''' in d) > 0 then return; end if;
  n := replace(d, $p$    'in_cms', exists (select 1 from k),$p$,
$p$    'in_cms', exists (select 1 from k),
    'type_change', (coalesce((select value->'test_tickets' from s) @> to_jsonb(p_ticket), false) or coalesce((select (value->>'type_enabled')::boolean from s), false))
                   and not exists (select 1 from k where k.ticket_type like 'P.Portal%'),
    'types', public.cms_ticket_types(coalesce((select insurer_key from k), 'aya_sompo')),
    'creating', coalesce((select (value->>'create_enabled')::boolean from s), false),$p$);
  if n = d then raise exception 'cms_api_write_check_v2: anchor not found'; end if;
  execute n;
end
$do$;

-- A test ticket that stayed long enough to be synced left a ghost in the CMS after it was deleted in Freshdesk.
-- This removes it from the CMS too. It only touches tickets the CMS itself created as tests.
create or replace function public.cms_api_test_ticket_gone(p_ticket bigint, p_actor text)
returns jsonb language plpgsql set search_path to '' as $function$
declare v_case uuid; v_left int;
begin
  if not exists (select 1 from public.cms_fd_writes w where w.ticket_id = p_ticket and w.ok
                   and (w.action = 'create_test' or (w.action = 'create' and coalesce((w.detail->>'test')::boolean, false)))) then
    return jsonb_build_object('ok', false, 'error', 'not a test ticket made from the CMS');
  end if;
  delete from public.cms_case_links l where l.target_type = 'fd_ticket' and l.target_id = p_ticket::text;
  select k.case_id into v_case from public.cms_fd_tickets k where k.ticket_id = p_ticket;
  if not found then return jsonb_build_object('ok', true, 'in_cms', false); end if;
  delete from public.cms_fd_tickets k where k.ticket_id = p_ticket;
  if v_case is not null then
    select count(*) into v_left from public.cms_fd_tickets k where k.case_id = v_case;
    if v_left = 0 then delete from public.cms_cases c where c.id = v_case;
    else perform public.cms_refresh_case(v_case); end if;
  end if;
  insert into public.cms_audit_log (actor, action, target, detail) values (p_actor, 'remove_test_ticket', p_ticket::text, jsonb_build_object('case_removed', coalesce(v_left, 1) = 0));
  return jsonb_build_object('ok', true, 'in_cms', true, 'case_removed', coalesce(v_left, 1) = 0);
end
$function$;
revoke all on function public.cms_api_test_ticket_gone(bigint, text) from public, anon, authenticated;
grant execute on function public.cms_api_test_ticket_gone(bigint, text) to service_role;

do $do$
declare d text; n text;
begin
  d := pg_get_functiondef('public.cms_api_create_check(text,text,text)'::regprocedure);
  if position('''tests''' in d) > 0 then return; end if;
  n := replace(d, $p$    'insurers', (select$p$, $p$    'tests', case when p_role = 'admin' then coalesce((select value->'test_tickets' from s), '[]'::jsonb) else '[]'::jsonb end,
    'insurers', (select$p$);
  if n = d then raise exception 'cms_api_create_check: anchor not found'; end if;
  execute n;
end
$do$;

-- The summary counts failed AI briefs separately, so the dashboard can say plainly when the AI is not answering
-- (21 Dec: the AI account had no credit left for two days and the header still said "briefs are being rewritten").
do $do$
declare r record; d text; n text;
begin
  for r in select oid from pg_proc where proname = 'cms_api_summary' and pronamespace = 'public'::regnamespace loop
    d := pg_get_functiondef(r.oid);
    if position('briefs_failed' in d) > 0 then continue; end if;
    n := replace(d, $p$'older', (select value from public.cms_sync_state where key = 'fd_backfill')$p$,
      $p$'briefs_failed', (select count(*) from public.cms_cases x join public.cms_ai_chronology y on y.case_id = x.id where x.status = 'open' and y.status = 'failed'),
        'older', (select value from public.cms_sync_state where key = 'fd_backfill')$p$);
    if n = d then raise exception 'cms_api_summary: anchor not found'; end if;
    execute n;
  end loop;
end
$do$;
