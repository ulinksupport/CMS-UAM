-- Myanmar CMS, 11 Dec 2026. Applied as cms_freshdesk_write_gate_and_log.
-- Writing to Freshdesk from the CMS (reply, status change, test-ticket delete). Off by default.
create table if not exists public.cms_fd_writes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  ticket_id bigint not null,
  action text not null check (action in ('reply', 'status', 'delete_test')),
  detail jsonb not null default '{}'::jsonb,
  ok boolean not null,
  error text
);
alter table public.cms_fd_writes enable row level security;
create index if not exists cms_fd_writes_ticket_idx on public.cms_fd_writes (ticket_id, at desc);

insert into public.cms_sync_state (key, value)
values ('write_settings', jsonb_build_object('enabled', false, 'test_tickets', '[]'::jsonb, 'reply_agent_email', 'claims@ulinkmyanmar.com', 'closed_status', 5))
on conflict (key) do nothing;

create or replace function public.cms_api_write_check(p_ticket bigint, p_actor text, p_role text)
returns jsonb language sql stable set search_path to '' as $$
  with s as (select value from public.cms_sync_state where key = 'write_settings'),
  k as (select ticket_id, case_id, status_code, status_label, insurer_key, is_final from public.cms_fd_tickets where ticket_id = p_ticket)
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
    'reply_agent_email', (select value->>'reply_agent_email' from s),
    'closed_status', coalesce((select (value->>'closed_status')::int from s), 5),
    'statuses', (select jsonb_agg(jsonb_build_object('code', status_code, 'label', status_label) order by status_label)
                   from (select status_code, max(status_label) as status_label from public.cms_fd_tickets
                          where status_code is not null and insurer_key is not distinct from coalesce((select insurer_key from k), insurer_key)
                          group by status_code having count(*) >= 3) q))
$$;

create or replace function public.cms_api_write_log(p_ticket bigint, p_actor text, p_action text, p_detail jsonb, p_ok boolean, p_error text default null)
returns jsonb language sql set search_path to '' as $$
  insert into public.cms_fd_writes (actor, ticket_id, action, detail, ok, error)
  values (p_actor, p_ticket, p_action, coalesce(p_detail, '{}'::jsonb), p_ok, left(p_error, 500))
  returning jsonb_build_object('ok', true, 'id', id)
$$;

revoke all on function public.cms_api_write_check(bigint, text, text) from public, anon, authenticated;
revoke all on function public.cms_api_write_log(bigint, text, text, jsonb, boolean, text) from public, anon, authenticated;
grant execute on function public.cms_api_write_check(bigint, text, text) to service_role;
grant execute on function public.cms_api_write_log(bigint, text, text, jsonb, boolean, text) to service_role;
