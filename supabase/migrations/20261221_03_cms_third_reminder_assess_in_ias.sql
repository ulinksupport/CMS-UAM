-- Applied 21 Dec 2026 as "cms_third_reminder_means_assess_in_ias_not_close".
-- Agreed with the claims team on the 21 Dec demo call: three reminders without a reply is not a reason to close a
-- ticket. The claim is still assessed in IAS with the documents available, and the ticket closes only after that.
-- Automatic closing was switched off the same day: cms_sync_state 'write_settings' -> auto_close.enabled = false.
do $do$
declare src text;
  a1 text := $p$ready = true only when Ulink has sent the third reminder for missing documents and the member has not replied since, or the case is finished but a ticket is still open. Give the reason. Otherwise ready = false.$p$;
  b1 text := $p$ready = true only when the case is finished but a ticket is still open (the claim was paid or rejected, or the member confirmed nothing more is needed). Give the reason. Otherwise ready = false. A third reminder with no reply is NOT a reason to close: the team then proceeds with claim assessment in IAS with the documents available, so say that as the next step and keep ready = false.$p$;
  a2 text := $p$        ai_can_close = coalesce((new.overview->'overview'->'ready_to_close'->>'ready') = 'true', false)$p$;
  b2 text := $p$        ai_can_close = coalesce((new.overview->'overview'->'ready_to_close'->>'ready') = 'true', false) and coalesce(new.overview->'overview'->'ready_to_close'->>'reason', '') !~* 'remind'$p$;
begin
  select pg_get_functiondef(p.oid) into src from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'cms_ai_system_prompt';
  if src is null then raise exception 'cms_ai_system_prompt not found'; end if;
  if position(b1 in src) = 0 then
    if position(a1 in src) = 0 then raise exception 'cms_ai_system_prompt: anchor not found'; end if;
    execute replace(src, a1, b1);
  end if;
  select pg_get_functiondef(p.oid) into src from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'cms_cases_ai_sync';
  if src is null then raise exception 'cms_cases_ai_sync not found'; end if;
  if position(b2 in src) = 0 then
    if position(a2 in src) = 0 then raise exception 'cms_cases_ai_sync: anchor not found'; end if;
    execute replace(src, a2, b2);
  end if;
end
$do$;
update public.cms_cases set ai_can_close = false where ai_can_close and ai_close_reason ~* 'remind';
