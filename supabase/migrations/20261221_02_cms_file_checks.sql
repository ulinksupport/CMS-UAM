-- Applied 21 Dec 2026 as "cms_file_checks_stored_verdict_for_pdf_attachments" and "cms_file_check_for_one_ticket".
-- Whether a PDF attachment is whole or cut off, decided once and kept, so opening a file never depends on how
-- Freshdesk's file host answers at that moment. Filled by n8n workflow "[LIVE] MM CMS - 4 - Check PDF Attachments"
-- (R4YMD5aVm1trQkYc) and by the CMS Worker when it can judge a file itself.
create table if not exists public.cms_file_checks (
  event_id uuid not null references public.cms_events(id) on delete cascade,
  idx int not null,
  size bigint,
  verdict text not null check (verdict in ('ok', 'cut_off', 'unknown')),
  detail text,
  checked_by text not null,
  checked_at timestamptz not null default now(),
  primary key (event_id, idx)
);
alter table public.cms_file_checks enable row level security;
revoke all on table public.cms_file_checks from public, anon, authenticated;
grant select, insert, update, delete on table public.cms_file_checks to service_role;

create or replace function public.cms_file_check_next(p_limit int default 8) returns jsonb
language sql security definer set search_path = '' as $f$
  with files as (
    select ev.id as event_id, (a.ord - 1)::int as idx, ev.ticket_id, ev.source_id, ev.occurred_at,
           a.att->>'name' as fname, (a.att->>'size')::numeric as fsize
    from public.cms_events ev
    cross join lateral jsonb_array_elements(ev.attachments) with ordinality as a(att, ord)
    where ev.source = 'freshdesk' and ev.ticket_id is not null and jsonb_typeof(ev.attachments) = 'array'
      and jsonb_typeof(a.att->'size') = 'number'
      and (lower(a.att->>'name') like '%.pdf' or lower(coalesce(a.att->>'type', '')) like '%pdf%')
      and (a.att->>'size')::numeric between 1024 and 10485760
      and not exists (select 1 from public.cms_file_checks chk where chk.event_id = ev.id and chk.idx = (a.ord - 1)::int
                      and (chk.verdict <> 'unknown' or chk.checked_at > now() - interval '1 day'))
  ), picked as (
    select files.ticket_id, max(files.occurred_at) as latest, coalesce(bool_or(tk.status_code not in (4, 5)), false) as is_open
    from files left join public.cms_fd_tickets tk on tk.ticket_id = files.ticket_id
    group by files.ticket_id
    order by 3 desc, 2 desc
    limit greatest(1, least(coalesce(p_limit, 8), 25))
  )
  select coalesce(jsonb_agg(jsonb_build_object('ticket_id', picked.ticket_id, 'files',
           (select jsonb_agg(jsonb_build_object('event_id', files.event_id, 'idx', files.idx, 'source_id', files.source_id, 'name', files.fname, 'size', files.fsize))
            from files where files.ticket_id = picked.ticket_id))), '[]'::jsonb)
  from picked;
$f$;

create or replace function public.cms_file_check_for_ticket(p_ticket bigint) returns jsonb
language sql security definer set search_path = '' as $f$
  with files as (
    select ev.id as event_id, (a.ord - 1)::int as idx, ev.ticket_id, ev.source_id,
           a.att->>'name' as fname, (a.att->>'size')::numeric as fsize
    from public.cms_events ev
    cross join lateral jsonb_array_elements(ev.attachments) with ordinality as a(att, ord)
    where ev.source = 'freshdesk' and ev.ticket_id = p_ticket and jsonb_typeof(ev.attachments) = 'array'
      and jsonb_typeof(a.att->'size') = 'number'
      and (lower(a.att->>'name') like '%.pdf' or lower(coalesce(a.att->>'type', '')) like '%pdf%')
      and (a.att->>'size')::numeric between 1024 and 10485760
      and not exists (select 1 from public.cms_file_checks chk where chk.event_id = ev.id and chk.idx = (a.ord - 1)::int and chk.verdict <> 'unknown')
  )
  select case when exists (select 1 from files)
    then jsonb_build_array(jsonb_build_object('ticket_id', p_ticket, 'files',
           (select jsonb_agg(jsonb_build_object('event_id', files.event_id, 'idx', files.idx, 'source_id', files.source_id, 'name', files.fname, 'size', files.fsize)) from files)))
    else '[]'::jsonb end;
$f$;

create or replace function public.cms_file_check_save(p_rows jsonb, p_by text default 'n8n') returns int
language sql security definer set search_path = '' as $f$
  with ins as (
    insert into public.cms_file_checks (event_id, idx, size, verdict, detail, checked_by)
    select (r.r->>'event_id')::uuid, (r.r->>'idx')::int, nullif(r.r->>'size', '')::numeric::bigint, r.r->>'verdict', left(r.r->>'detail', 200), coalesce(p_by, 'n8n')
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) as r(r)
    where r.r->>'verdict' in ('ok', 'cut_off', 'unknown')
      and exists (select 1 from public.cms_events ev where ev.id = (r.r->>'event_id')::uuid)
    on conflict (event_id, idx) do update
      set verdict = excluded.verdict, size = excluded.size, detail = excluded.detail, checked_by = excluded.checked_by, checked_at = now()
      where excluded.verdict <> 'unknown' or public.cms_file_checks.verdict = 'unknown'
    returning 1)
  select count(*)::int from ins;
$f$;

revoke all on function public.cms_file_check_next(int) from public, anon, authenticated;
revoke all on function public.cms_file_check_for_ticket(bigint) from public, anon, authenticated;
revoke all on function public.cms_file_check_save(jsonb, text) from public, anon, authenticated;
grant execute on function public.cms_file_check_next(int) to service_role;
grant execute on function public.cms_file_check_for_ticket(bigint) to service_role;
grant execute on function public.cms_file_check_save(jsonb, text) to service_role;

-- cms_api_event_file also returns what is known about the file ('verdict'): patched in place, anchor checked.
do $do$
declare src text; anchor text := $p$'name', f->>'name', 'size', f->'size');$p$;
begin
  select pg_get_functiondef(p.oid) into src from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'cms_api_event_file';
  if src is null then raise exception 'cms_api_event_file not found'; end if;
  if position($p$'verdict'$p$ in src) > 0 then return; end if;
  if position(anchor in src) = 0 then raise exception 'cms_api_event_file: anchor not found'; end if;
  src := replace(src, anchor, $p$'name', f->>'name', 'size', f->'size', 'verdict', (select chk.verdict from public.cms_file_checks chk where chk.event_id = e.id and chk.idx = greatest(coalesce(p_index, 0), 0) and chk.verdict <> 'unknown'));$p$);
  execute src;
end
$do$;
