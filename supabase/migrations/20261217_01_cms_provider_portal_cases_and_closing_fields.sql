-- 17 Dec 2026.
-- 1. Notices from Ulink's provider portal ("P.Portal ..." tickets) each stood as their own case: 89 notices for 27 portal
--    cases. Every notice carries the portal's case number (for example 11-D13K3C-2626), so they are linked by it, together
--    with any LOG ticket of the team that quotes the same number. 20 of the resulting cases are test entries
--    ("Testing Hospital", "Testing Insurance"); those never ask for action.
alter table public.cms_ticket_refs drop constraint cms_ticket_refs_kind_check;
alter table public.cms_ticket_refs add constraint cms_ticket_refs_kind_check check (kind = any (array['ticket', 'claim_no', 'aya_claim', 'aya_case', 'crm', 'portal_case']));

do $do$
declare d text; n text;
begin
  d := pg_get_functiondef('public.cms_extract_refs(bigint)'::regprocedure);
  if position('portal_case' in d) = 0 then
    n := replace(d, $p$select 'ticket', r::text, 'note' from unnest(coalesce(k.noted_ticket_refs, '{}')) r$p$,
      $p$select 'ticket', r::text, 'note' from unnest(coalesce(k.noted_ticket_refs, '{}')) r
    union all
    select 'portal_case', upper(m[1]), s.origin
      from src s, regexp_matches(s.txt, '(?<![0-9A-Za-z])(\d{2}-(?=[0-9A-Z]*[A-Z])[0-9A-Z]{6}-\d{4})(?![0-9A-Za-z])', 'g') m
      where s.origin <> 'field'$p$);
    n := replace(n, $p$public.cms_norm_name(v_sub[2])),$p$,
      $p$public.cms_norm_name(v_sub[2]),
      case when k.ticket_type like 'P.Portal%' then public.cms_norm_name((regexp_match(v_body, 'Member Name:\s*(.{3,60}?)\s+NRC\s*/'))[1]) end),$p$);
    if n = d then raise exception 'cms_extract_refs: anchor not found'; end if;
    execute n;
  end if;

  d := pg_get_functiondef('public.cms_link_candidates(bigint)'::regprocedure);
  if position('portal_case' in d) = 0 then
    n := replace(d, $p$<= case m.kind when 'crm' then 4 else 8 end$p$, $p$<= case m.kind when 'crm' then 4 when 'portal_case' then 60 else 8 end$p$);
    n := replace(n, $p$when 'aya_case' then 'insurer case number' else 'CRM reference' end$p$, $p$when 'aya_case' then 'insurer case number' when 'portal_case' then 'provider portal case number' else 'CRM reference' end$p$);
    if n = d then raise exception 'cms_link_candidates: anchor not found'; end if;
    execute n;
  end if;

  d := pg_get_functiondef('public.cms_link_ticket_v2(bigint,integer)'::regprocedure);
  if position('portal_case' in d) = 0 then
    n := replace(d, $p$m.kind in ('aya_case', 'aya_claim', 'claim_no')$p$, $p$m.kind in ('aya_case', 'aya_claim', 'claim_no', 'portal_case')$p$);
    if n = d then raise exception 'cms_link_ticket_v2: anchor not found'; end if;
    execute n;
  end if;
end
$do$;

create or replace function public.cms_cases_portal_test()
returns trigger language plpgsql set search_path to '' as $function$
begin
  if exists (select 1 from public.cms_fd_tickets k join public.cms_events e on e.ticket_id = k.ticket_id and e.event_type = 'ticket_created'
              where k.case_id = new.id and e.body_text ~* '(Insurer|Provider):\s*Testing') then
    new.ai_attention := 'low'; new.ai_waiting_on := 'none'; new.ai_reason := 'Test entry from the provider portal. Nothing to do.'; new.ai_can_close := false;
  end if;
  return new;
end
$function$;
revoke all on function public.cms_cases_portal_test() from public, anon, authenticated;

create or replace trigger cms_cases_portal_test_trg
  before insert or update on public.cms_cases
  for each row when (new.ticket_type like 'P.Portal%')
  execute function public.cms_cases_portal_test();

-- 2. Filling in the five fields Freshdesk requires before a ticket can be closed, from the "Due to close" page.
--    Off for real tickets until tested live on a test ticket (write_settings.fields_enabled).
alter table public.cms_fd_writes drop constraint cms_fd_writes_action_check;
alter table public.cms_fd_writes add constraint cms_fd_writes_action_check check (action = any (array['reply', 'status', 'note', 'fields', 'delete_test', 'create_test']));
update public.cms_sync_state set value = jsonb_set(value, '{fields_enabled}', 'false'::jsonb, true), updated_at = now()
 where key = 'write_settings' and not (value ? 'fields_enabled');
do $do$
declare d text;
begin
  d := pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure);
  if position('''fields''' in d) > 0 then return; end if;
  execute replace(d, '''in_cms'', exists (select 1 from k),',
    '''in_cms'', exists (select 1 from k),' || E'\n' ||
    '    ''fields'', coalesce((select value->''test_tickets'' from s) @> to_jsonb(p_ticket), false) or coalesce((select (value->>''fields_enabled'')::boolean from s), false),');
end
$do$;
