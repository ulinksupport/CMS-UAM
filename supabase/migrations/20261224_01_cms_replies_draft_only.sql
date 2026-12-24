-- Replies are drafted in the CMS and sent from Freshdesk (decision of 22 Dec 2026). Test tickets are not an exception.
-- To allow sending again: update cms_sync_state set value = value || '{"reply_enabled": true}' where key = 'write_settings';
update public.cms_sync_state set value = value || '{"reply_enabled": false}'::jsonb, updated_at = now() where key = 'write_settings';
do $do$
declare d text; n text;
begin
  select pg_get_functiondef('public.cms_api_write_check_v2(bigint,text,text)'::regprocedure) into d;
  if position('''reply_enabled''' in d) > 0 then return; end if;
  n := replace(d, $a$'no_reply_reason', (select 'This ticket is a notice from the provider portal, which the team does not answer by email. Add an internal note instead.' from k where k.ticket_type like 'P.Portal%'),$a$,
    $b$'reply_enabled', coalesce((select (value->>'reply_enabled')::boolean from s), false),
    'no_reply_reason', case when not coalesce((select (value->>'reply_enabled')::boolean from s), false) then 'Emails are not sent from the CMS. Copy the draft and send it from Freshdesk.'
       else (select 'This ticket is a notice from the provider portal, which the team does not answer by email. Add an internal note instead.' from k where k.ticket_type like 'P.Portal%') end,$b$);
  if n = d then raise exception 'anchor not found'; end if;
  execute n;
end $do$;
