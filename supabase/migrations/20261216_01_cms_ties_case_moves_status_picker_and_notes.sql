-- 16 Dec 2026. Applied live in six small migrations; gathered here in order.

-- 1. A ticket that matched two cases equally was linked to neither. That is right when the cases are different claims.
--    It is wrong when both cases hold the very claim number this ticket names (the same claim sitting in two cases):
--    then the ticket goes to the one whose claim ticket is oldest, and the other case stays listed for review.
do $do$
declare d text; n text;
begin
  d := pg_get_functiondef('public.cms_link_ticket_v2(bigint,integer)'::regprocedure);
  if position('same claim sitting in two cases' in d) > 0 then return; end if;
  if position('v_status := ''conflict''; v_best := null;' in d) = 0 then raise exception 'cms_link_ticket_v2: anchor not found'; end if;
  n := replace(d, 'v_status := ''conflict''; v_best := null;',
    '-- the same claim sitting in two cases is not a conflict: take the case with the oldest claim ticket' || E'\n' ||
    '        if exists (select 1 from jsonb_array_elements(v_c) e(x)' || E'\n' ||
    '                    where (e.x->>''auto_ok'')::boolean and (v_best->>''score'')::int - (e.x->>''score'')::int < 10' || E'\n' ||
    '                      and not exists (select 1 from public.cms_ticket_refs m join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value' || E'\n' ||
    '                                        join public.cms_fd_tickets zt on zt.ticket_id = r.ticket_id' || E'\n' ||
    '                                       where m.ticket_id = p_ticket and m.kind in (''aya_case'', ''aya_claim'', ''claim_no'')' || E'\n' ||
    '                                         and zt.case_id = (e.x->>''case_id'')::uuid and zt.ticket_id <> p_ticket)) then' || E'\n' ||
    '          v_status := ''conflict''; v_best := null;' || E'\n' ||
    '        else' || E'\n' ||
    '          select e.x into v_best from jsonb_array_elements(v_c) e(x)' || E'\n' ||
    '           where (e.x->>''auto_ok'')::boolean and (v_best->>''score'')::int - (e.x->>''score'')::int < 10' || E'\n' ||
    '           order by (select min(zt.fd_created_at) from public.cms_fd_tickets zt where zt.case_id = (e.x->>''case_id'')::uuid and zt.ticket_role = ''primary'') nulls last,' || E'\n' ||
    '                    e.x->>''case_id'' limit 1;' || E'\n' ||
    '        end if;');
  execute n;
end
$do$;

-- 2. When the linker moves the last ticket out of a case, that case is removed. A page already open on it, or a saved
--    link, then found nothing. This records where the tickets went, so the old address opens the new case.
create table if not exists public.cms_case_moves (
  old_case uuid primary key,
  new_case uuid not null,
  moved_at timestamptz not null default now()
);
alter table public.cms_case_moves enable row level security;
revoke all on public.cms_case_moves from anon, authenticated;

create or replace function public.cms_fd_ticket_case_move_log()
returns trigger language plpgsql set search_path to '' as $function$
begin
  insert into public.cms_case_moves (old_case, new_case) values (old.case_id, new.case_id)
  on conflict (old_case) do update set new_case = excluded.new_case, moved_at = now();
  return null;
end
$function$;
revoke all on function public.cms_fd_ticket_case_move_log() from public, anon, authenticated;

create or replace trigger cms_fd_ticket_case_move_log_trg
  after update of case_id on public.cms_fd_tickets
  for each row when (old.case_id is not null and new.case_id is not null and old.case_id is distinct from new.case_id)
  execute function public.cms_fd_ticket_case_move_log();

create or replace function public.cms_api_case_moved(p_case uuid)
returns jsonb language sql stable set search_path to '' as $function$
  with recursive hop(id, n) as (
    select p_case, 0
    union all
    select nx.id, h.n + 1 from hop h join lateral (
      select coalesce(
        (select m.new_case from public.cms_case_moves m where m.old_case = h.id),
        (select l.case_id from public.cms_audit_log l where l.action = 'merge_cases' and l.target = h.id::text order by l.at desc limit 1)) as id) nx on nx.id is not null
    where h.n < 6 and not exists (select 1 from public.cms_cases c where c.id = h.id))
  select jsonb_build_object('moved_to', (select h.id from hop h join public.cms_cases c on c.id = h.id where h.n > 0 order by h.n limit 1))
$function$;

-- 3. Questions asked of the assistant, ticked-off steps and case notes follow the tickets when a case is replaced.
create or replace function public.cms_cases_keep_agent_work()
returns trigger language plpgsql set search_path to '' as $function$
declare v_new uuid;
begin
  select m.new_case into v_new from public.cms_case_moves m where m.old_case = old.id;
  if v_new is not null and v_new <> old.id and exists (select 1 from public.cms_cases c where c.id = v_new) then
    update public.cms_ai_chat set case_id = v_new where case_id = old.id;
    update public.cms_knowledge set case_id = v_new where case_id = old.id;
    update public.cms_guidance_resolutions r set case_id = v_new
     where r.case_id = old.id and not exists (select 1 from public.cms_guidance_resolutions r2 where r2.case_id = v_new and r2.action_key = r.action_key);
  end if;
  return old;
end
$function$;
revoke all on function public.cms_cases_keep_agent_work() from public, anon, authenticated;

create or replace trigger cms_cases_keep_agent_work_trg
  before delete on public.cms_cases
  for each row execute function public.cms_cases_keep_agent_work();

-- 4. Internal notes from the CMS, off for real tickets until tested live (write_settings.notes_enabled).
alter table public.cms_fd_writes drop constraint cms_fd_writes_action_check;
alter table public.cms_fd_writes add constraint cms_fd_writes_action_check check (action = any (array['reply', 'status', 'note', 'delete_test', 'create_test']));
update public.cms_sync_state set value = jsonb_set(value, '{notes_enabled}', 'false'::jsonb, true), updated_at = now()
 where key = 'write_settings' and not (value ? 'notes_enabled');

-- 5. cms_api_write_check_v2: the status list after a reply holds every status the insurer's tickets use, without the
--    "Overdue" markers Freshdesk's own timers set; and it says whether notes are switched on.
do $do$
declare d text; n text;
begin
  d := pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure);
  n := d;
  if position('is_overdue_marker' in n) = 0 then
    n := replace(n, 'where status_code is not null and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)',
      'where status_code is not null and status_label is distinct from ''Other'' and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)' || E'\n' ||
      '                            and not exists (select 1 from public.cms_fd_status_map sm where sm.code = status_code and sm.is_overdue_marker)');
    n := replace(n, 'group by status_code having count(*) >= 3', 'group by status_code having count(*) >= 1');
  end if;
  if position('''notes''' in n) = 0 then
    n := replace(n, '''in_cms'', exists (select 1 from k),',
      '''in_cms'', exists (select 1 from k),' || E'\n' ||
      '    ''notes'', coalesce((select value->''test_tickets'' from s) @> to_jsonb(p_ticket), false) or coalesce((select (value->>''notes_enabled'')::boolean from s), false),');
  end if;
  if n <> d then execute n; end if;
end
$do$;

-- 6. "P.Portal ..." tickets are notices from Ulink's own provider portal (sender @ulink.clinic). The team has never
--    answered one by email (0 of 89), so the CMS does not offer to. Notes and status changes still work on them.
do $do$
declare d text;
begin
  d := pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure);
  if position('no_reply_reason' in d) > 0 then return; end if;
  execute replace(d, '''in_cms'', exists (select 1 from k),',
    '''in_cms'', exists (select 1 from k),' || E'\n' ||
    '    ''no_reply_reason'', (select ''This ticket is a notice from the provider portal, which the team does not answer by email. Add an internal note instead.'' from k where k.ticket_type like ''P.Portal%''),');
end
$do$;

-- 7. Internal notes were tested on a test ticket on 16 Dec and switched on for the team.
update public.cms_sync_state set value = jsonb_set(value, '{notes_enabled}', 'true'::jsonb, true), updated_at = now() where key = 'write_settings';
