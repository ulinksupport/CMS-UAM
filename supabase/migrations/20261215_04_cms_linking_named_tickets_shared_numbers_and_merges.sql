-- 15 Dec 2026. Linking corrections found by reading the team's own notes on linked tickets, plus the member history.
-- The first block patches three existing functions in place (their full text lives in the database).

-- 1. A name written with different spacing is the same name ("thu zar" / "thuzar").
create or replace function public.cms_name_match(a text, b text)
returns text language sql immutable set search_path to '' as $function$
  select case when a is null or b is null then 'unknown'
              when a = b or position(a in b) > 0 or position(b in a) > 0 or extensions.similarity(a, b) >= 0.55
                or replace(a, ' ', '') = replace(b, ' ', '')
                or extensions.similarity(replace(a, ' ', ''), replace(b, ' ', '')) >= 0.6 then 'match'
              else 'mismatch' end
$function$;

do $do$
declare d text; n text;
begin
  -- 2. Some NOC subjects put the plan ("Group B", "Individual") or a claim number in the bracket after the policy.
  --    That is not a member name, so the member is left unknown instead of wrong.
  d := pg_get_functiondef('public.cms_extract_refs(bigint)'::regprocedure);
  if position('  update public.cms_fd_tickets set' in d) = 0 then raise exception 'cms_extract_refs: anchor not found'; end if;
  if position('not a member name' in d) = 0 then
    n := replace(d, '  update public.cms_fd_tickets set',
      E'  -- a plan name or a claim number in that bracket is not a member name\n' ||
      E'  if v_sub is not null and v_sub[2] ~* ''^\\s*((individual|group|plan)\\M|cl\\s*/|aya\\s*-\\s*cl)'' then v_sub[2] := null; end if;\n' ||
      '  update public.cms_fd_tickets set');
    execute n;
  end if;

  -- 3. Candidates: (a) any claim or case number the two sides share means the numbers agree, wherever it was written;
  --    (b) when the team names the other ticket in a note or subject, that is trusted over a differing name or number
  --        (their notes say things like "new correct ticket", "same with", "previous ticket").
  d := pg_get_functiondef('public.cms_link_candidates(bigint)'::regprocedure);
  if position('as named' in d) = 0 then
    if position('when not exists (select 1 from my m where m.origin in (''field'', ''subject'') and m.kind in (''claim_no'', ''aya_claim'', ''aya_case''))' in d) = 0
       or position('where o.case_id = a.case_id and o.ticket_id <> p_ticket) as days_apart' in d) = 0
       or position('''days_apart'', c.days_apart,' in d) = 0
       or position('c.member <> ''mismatch'' and c.claim_numbers <> ''differ'' and coalesce(c.days_apart, 0) <= 540' in d) = 0 then
      raise exception 'cms_link_candidates: anchor not found';
    end if;
    n := replace(d, 'when not exists (select 1 from my m where m.origin in (''field'', ''subject'') and m.kind in (''claim_no'', ''aya_claim'', ''aya_case''))',
      'when exists (select 1 from my m join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value join public.cms_fd_tickets o on o.ticket_id = r.ticket_id' ||
      ' where m.kind in (''claim_no'', ''aya_claim'', ''aya_case'') and o.case_id = a.case_id and o.ticket_id <> p_ticket) then ''agree''' || E'\n          ' ||
      'when not exists (select 1 from my m where m.origin in (''field'', ''subject'') and m.kind in (''claim_no'', ''aya_claim'', ''aya_case''))');
    n := replace(n, 'where o.case_id = a.case_id and o.ticket_id <> p_ticket) as days_apart',
      'where o.case_id = a.case_id and o.ticket_id <> p_ticket) as days_apart,' || E'\n      ' ||
      'exists (select 1 from ev e where e.case_id = a.case_id and e.kind = ''ticket'') as named');
    n := replace(n, '''days_apart'', c.days_apart,', '''days_apart'', c.days_apart, ''named'', c.named,');
    n := replace(n, 'c.member <> ''mismatch'' and c.claim_numbers <> ''differ'' and coalesce(c.days_apart, 0) <= 540',
      '(c.named or (c.member <> ''mismatch'' and c.claim_numbers <> ''differ'')) and coalesce(c.days_apart, 0) <= 540');
    execute n;
  end if;

  -- 4. The AI check follows the same rule, and a missing check no longer blocks a confident match.
  d := pg_get_functiondef('public.cms_link_ai_save(bigint,text,text)'::regprocedure);
  if position('s.checks->>''named''' in d) = 0 then
    if position('if s.checks->>''member'' <> ''mismatch'' and s.checks->>''claim_numbers'' <> ''differ'' and v_conf >= v_need then' in d) = 0 then
      raise exception 'cms_link_ai_save: anchor not found';
    end if;
    n := replace(d, 'if s.checks->>''member'' <> ''mismatch'' and s.checks->>''claim_numbers'' <> ''differ'' and v_conf >= v_need then',
      'if (coalesce((s.checks->>''named'')::boolean, false) or (s.checks->>''member'' is distinct from ''mismatch'' and s.checks->>''claim_numbers'' is distinct from ''differ'')) and v_conf >= v_need then');
    execute n;
  end if;
end
$do$;

-- 5. Joining two cases. The linker moves one ticket at a time and never joins two cases that already hold tickets,
--    so the same claim number could sit in two CMS cases, and a new ticket naming it matched both and joined neither.
create or replace function public.cms_merge_cases(p_keep uuid, p_drop uuid, p_reason text)
returns jsonb language plpgsql set search_path to '' as $function$
declare v_moved int;
begin
  if p_keep is null or p_drop is null or p_keep = p_drop then return jsonb_build_object('ok', false, 'result', 'nothing to merge'); end if;
  perform 1 from public.cms_cases c where c.id in (p_keep, p_drop) order by c.id for update;
  if (select count(*) from public.cms_cases c where c.id in (p_keep, p_drop)) <> 2 then return jsonb_build_object('ok', false, 'result', 'case not found'); end if;

  update public.cms_events e set case_id = p_keep from public.cms_fd_tickets z where z.case_id = p_drop and e.ticket_id = z.ticket_id;
  update public.cms_fd_tickets set case_id = p_keep, link_method = case when link_method = 'manual' then 'manual' else 'auto' end, link_status = 'linked',
         link_reason = case when link_method = 'manual' then link_reason else left(p_reason, 300) end,
         link_checks = case when link_method = 'manual' then link_checks else jsonb_build_object('layer', 'Two cases held the same claim, so they were joined') end
   where case_id = p_drop;
  get diagnostics v_moved = row_count;

  -- keep what people added to the case that goes away
  update public.cms_case_links l set case_id = p_keep
   where l.case_id = p_drop and not exists (select 1 from public.cms_case_links l2 where l2.case_id = p_keep and l2.target_type = l.target_type and l2.target_id = l.target_id);
  update public.cms_ai_chat set case_id = p_keep where case_id = p_drop;
  update public.cms_knowledge set case_id = p_keep where case_id = p_drop;
  update public.cms_guidance_resolutions r set case_id = p_keep
   where r.case_id = p_drop and not exists (select 1 from public.cms_guidance_resolutions r2 where r2.case_id = p_keep and r2.action_key = r.action_key);

  insert into public.cms_audit_log (actor, action, case_id, target, detail)
  values ('linker', 'merge_cases', p_keep, p_drop::text, jsonb_build_object('reason', p_reason, 'tickets_moved', v_moved));

  delete from public.cms_cases where id = p_drop and not exists (select 1 from public.cms_fd_tickets z where z.case_id = p_drop);
  perform public.cms_refresh_case(p_keep);
  return jsonb_build_object('ok', true, 'kept', p_keep, 'tickets_moved', v_moved);
end
$function$;

-- Joins cases that hold the same claim number, insurer claim number or insurer case number. Only when:
-- the number is written in a field or the subject on every ticket involved (the evidence the linker accepts without a
-- second check), it is on 2 to 8 tickets, every member name known across the cases is the same person, the joined case
-- would hold at most 10 tickets, and no person has unlinked or dismissed a link between them.
-- The case with the earliest claim ticket is kept. Run by hand; not scheduled.
create or replace function public.cms_consolidate_split_cases(p_limit integer default 50)
returns jsonb language plpgsql set search_path to '' as $function$
declare g record; v_keep uuid; v_drop uuid; v_done int := 0; v_groups int := 0;
begin
  for g in
    select r.kind, r.value, array_agg(distinct k.case_id) as cases
      from public.cms_ticket_refs r join public.cms_fd_tickets k on k.ticket_id = r.ticket_id
     where r.kind in ('aya_case', 'aya_claim', 'claim_no') and r.origin in ('field', 'subject') and k.case_id is not null
     group by 1, 2 having count(distinct r.ticket_id) between 2 and 8 and count(distinct k.case_id) between 2 and 4
     order by 2 limit greatest(1, least(coalesce(p_limit, 50), 500))
  loop
    -- look again: an earlier merge in this run may already have joined them
    select array_agg(distinct k.case_id) into g.cases from public.cms_ticket_refs r join public.cms_fd_tickets k on k.ticket_id = r.ticket_id
     where r.kind = g.kind and r.value = g.value and r.origin in ('field', 'subject') and k.case_id is not null;
    if coalesce(cardinality(g.cases), 0) < 2 then continue; end if;
    if (select count(*) from public.cms_fd_tickets z where z.case_id = any(g.cases)) > 10 then continue; end if;
    if (select count(distinct z.insurer_key) from public.cms_fd_tickets z where z.case_id = any(g.cases)) > 1 then continue; end if;
    if exists (select 1 from public.cms_fd_tickets a join public.cms_fd_tickets b on a.member_key < b.member_key
                where a.case_id = any(g.cases) and b.case_id = any(g.cases) and public.cms_name_match(a.member_key, b.member_key) <> 'match') then continue; end if;
    if exists (select 1 from public.cms_case_links l join public.cms_fd_tickets z on z.ticket_id::text = l.target_id
                where l.target_type = 'fd_ticket' and l.method = 'manual' and l.status = 'unlinked' and z.case_id = any(g.cases) and l.case_id = any(g.cases)) then continue; end if;
    if exists (select 1 from public.cms_link_suggestions s join public.cms_fd_tickets z on z.ticket_id = s.ticket_id
                where s.status = 'rejected' and s.decided_by is distinct from 'AI check' and z.case_id = any(g.cases) and s.case_id = any(g.cases)) then continue; end if;
    select z.case_id into v_keep from public.cms_fd_tickets z where z.case_id = any(g.cases)
     order by (z.ticket_role = 'primary') desc, z.fd_created_at, z.ticket_id limit 1;
    v_groups := v_groups + 1;
    foreach v_drop in array g.cases loop
      if v_drop <> v_keep then
        perform public.cms_merge_cases(v_keep, v_drop, 'Same ' || case g.kind when 'claim_no' then 'claim number' when 'aya_claim' then 'insurer claim number' else 'insurer case number' end || ' ' || g.value || ' as the other tickets in this case');
        v_done := v_done + 1;
      end if;
    end loop;
  end loop;
  return jsonb_build_object('groups_joined', v_groups, 'cases_merged_away', v_done);
end
$function$;

-- 6. "Other cases for this member": every other case of the same person, newest first.
--    Same person = same member name on the same policy (or a policy unknown on one side), or the same personal sender address.
create or replace function public.cms_api_member_cases(p_case uuid)
returns jsonb language sql stable set search_path to '' as $function$
  with mine as (select * from public.cms_fd_tickets where case_id = p_case),
  me as (select (select insurer_key from mine limit 1) as insurer,
                array(select distinct m.member_key from mine m where m.member_key is not null) as names,
                array(select distinct m.policy_key from mine m where m.policy_key is not null) as policies,
                array(select distinct lower(m.requester_email) from mine m
                       where m.requester_email is not null and lower(m.requester_email) !~ '@(ayasompo\.com|ulinkassist\.com|ulinkmyanmar\.com|ulink\.clinic)$'
                         and (select count(*) from public.cms_fd_tickets z where z.requester_email = m.requester_email) <= 20) as mails),
  hit as (
    select o.case_id,
           bool_or(o.member_key = any(me.names)) as same_name,
           bool_or(lower(o.requester_email) = any(me.mails)) as same_mail,
           bool_or(o.policy_key = any(me.policies)) as same_policy,
           bool_or(o.policy_key is not null and cardinality(me.policies) > 0 and not (o.policy_key = any(me.policies))) as other_policy
      from public.cms_fd_tickets o cross join me
     where o.case_id is not null and o.case_id <> p_case and o.insurer_key is not distinct from me.insurer
       and (o.member_key = any(me.names) or lower(o.requester_email) = any(me.mails))
     group by o.case_id),
  ok as (select h.* from hit h where h.same_mail or h.same_policy or not h.other_policy),
  top as (select k.*, c.claim_id, c.status, c.status_label, c.opened_at, c.last_activity_at, c.ticket_ids, c.roles, c.ticket_type, c.ai_latest, c.ticket_count
            from ok k join public.cms_cases c on c.id = k.case_id order by c.opened_at desc limit 15)
  select jsonb_build_object(
    'total', (select count(*) from ok),
    'known', (select cardinality(names) > 0 or cardinality(mails) > 0 from me),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
        'case_id', t.case_id, 'claim_id', t.claim_id, 'first_ticket', t.ticket_ids[1], 'ticket_count', t.ticket_count,
        'type', t.ticket_type, 'roles', t.roles, 'status', t.status, 'status_label', t.status_label,
        'opened_at', t.opened_at, 'last_activity_at', t.last_activity_at, 'latest', left(t.ai_latest, 220),
        'why', case when t.same_name and t.same_mail then 'Same member and sender' when t.same_name and t.same_policy then 'Same member, same policy'
                    when t.same_name then 'Same member name' else 'Same sender address' end) order by t.opened_at desc) from top t), '[]'::jsonb))
$function$;

-- 7. Where a case went when it was joined into another one, so an old link still opens the right case.
create or replace function public.cms_api_case_moved(p_case uuid)
returns jsonb language sql stable set search_path to '' as $function$
  with recursive hop(id, n) as (
    select p_case, 0
    union all
    select a.case_id, h.n + 1 from hop h join lateral (
      select l.case_id from public.cms_audit_log l where l.action = 'merge_cases' and l.target = h.id::text order by l.at desc limit 1) a on true
    where h.n < 5)
  select jsonb_build_object('moved_to', (select h.id from hop h join public.cms_cases c on c.id = h.id where h.n > 0 order by h.n desc limit 1))
$function$;

revoke all on function public.cms_merge_cases(uuid, uuid, text), public.cms_consolidate_split_cases(integer), public.cms_api_member_cases(uuid), public.cms_api_case_moved(uuid) from public, anon, authenticated;
grant execute on function public.cms_merge_cases(uuid, uuid, text), public.cms_consolidate_split_cases(integer), public.cms_api_member_cases(uuid), public.cms_api_case_moved(uuid) to service_role;
