-- 17 Dec 2026. The linking engine as it runs in MyanmarDB today, in full, so the repo holds the whole of it.
-- These six functions were built up by in-place patches between 4 and 17 Dec (see the earlier migration files for why).
-- Also new today: when the AI check points at a case with almost no confidence (0.3 or less) and the member check
-- already says it is a different person, the suggestion is dismissed instead of waiting in "Links to check".

CREATE OR REPLACE FUNCTION public.cms_consolidate_split_cases(p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.cms_extract_refs(p_ticket bigint)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  k public.cms_fd_tickets%rowtype;
  v_body text; v_notes text; v_fields text; v_n int; v_sub text[];
begin
  select * into k from public.cms_fd_tickets where ticket_id = p_ticket;
  if not found then return 0; end if;
  select coalesce(max(body_text), '') into v_body from public.cms_events where source = 'freshdesk' and source_id = 'ticket:' || p_ticket;
  select coalesce(string_agg(body_text, E'\n'), '') into v_notes from public.cms_events where ticket_id = p_ticket and source = 'freshdesk' and is_private;
  v_fields := concat_ws(' | ', k.claim_id, k.custom_fields->>'cf_claim_number', k.custom_fields->>'cf_ayasompo_claim_number', k.custom_fields->>'cf_ayasompo_case_number');

  delete from public.cms_ticket_refs where ticket_id = p_ticket;
  with src(origin, txt) as (values ('field', v_fields), ('subject', coalesce(k.subject, '')), ('body', v_body), ('note', v_notes)),
  found as (
    select 'aya_case' as kind, 'AYA-CL-' || m[1] as value, s.origin
      from src s, regexp_matches(s.txt, 'AYA\s*-\s*CL\s*-\s*(\d{6,10})(?!\d)', 'gi') m
    union all
    select 'aya_claim', 'CL/' || upper(m[1]) || '/' || upper(m[2]) || '/' || m[3], s.origin
      from src s, regexp_matches(s.txt, '(?<![A-Za-z])CL\s*/\s*([A-Za-z]{2,4})\s*/\s*([A-Za-z]{2,4})\s*/\s*(\d{6,10})(?!\d)', 'gi') m
    union all
    select 'claim_no', m[1], 'field' from regexp_matches(v_fields, '(?<!\d)(\d{10})(?!\d)', 'g') m
    union all
    select 'claim_no', m[1], s.origin
      from src s, regexp_matches(s.txt, 'claim\s*(?:no\.?|number|num|id|ref(?:erence)?)?\s*[:#.\-]*\s*(\d{10})(?!\d)', 'gi') m
      where s.origin <> 'field'
    union all
    select 'claim_no', m[1], s.origin
      from src s, regexp_matches(s.txt, '#\s*:\s*(\d{10})(?!\d)', 'g') m
      where s.origin <> 'field'
    union all
    select 'crm', m[1], s.origin
      from src s, regexp_matches(s.txt, '(?<![A-Za-z])CRM\s*[:#\-]*\s*(\d{5,10})(?!\d)', 'gi') m
      where s.origin <> 'field'
    union all
    select 'ticket', m[1], 'subject'
      from regexp_matches(coalesce(k.subject, ''), '(?:ULINK\s*//\s*|#\s*|tickets?\s*(?:no\.?|number|id)?\s*[:#\-]*\s*)(\d{5,7})(?!\d)', 'gi') m
    union all
    select 'ticket', r::text, 'note' from unnest(coalesce(k.noted_ticket_refs, '{}')) r
    union all
    select 'portal_case', upper(m[1]), s.origin
      from src s, regexp_matches(s.txt, '(?<![0-9A-Za-z])(\d{2}-(?=[0-9A-Z]*[A-Z])[0-9A-Z]{6}-\d{4})(?![0-9A-Za-z])', 'g') m
      where s.origin <> 'field'
  )
  insert into public.cms_ticket_refs (ticket_id, kind, value, origin)
  select distinct p_ticket, f.kind, f.value, f.origin from found f
  where not (f.kind = 'ticket' and f.value = p_ticket::text)
  on conflict do nothing;
  get diagnostics v_n = row_count;

  -- "[policy] [member name]" as written in the subject
  v_sub := regexp_match(coalesce(k.subject, ''), '\[\s*(AYA/[A-Za-z]{2,4}/[A-Za-z]{2,4}/[0-9]{6,10})\s*\]\s*-?\s*\[\s*([^\]\[]{4,60}?)\s*\]');
  -- a plan name or a claim number in that bracket is not a member name
  if v_sub is not null and v_sub[2] ~* '^\s*((individual|group|plan)\M|cl\s*/|aya\s*-\s*cl)' then v_sub[2] := null; end if;
  update public.cms_fd_tickets set
    member_key = coalesce(
      public.cms_norm_name(coalesce(nullif(btrim(custom_fields->>'cf_claimant_name'), ''), nullif(btrim(custom_fields->>'cf_member_name'), ''))),
      public.cms_norm_name(v_sub[2]),
      case when k.ticket_type like 'P.Portal%' then public.cms_norm_name((regexp_match(v_body, 'Member Name:\s*(.{3,60}?)\s+NRC\s*/'))[1]) end),
    policy_key = coalesce(public.cms_norm_policy(custom_fields->>'cf_policy_number'), public.cms_norm_policy(v_sub[1]))
  where ticket_id = p_ticket;
  return v_n;
end
$function$
;

CREATE OR REPLACE FUNCTION public.cms_link_ai_save(p_ticket bigint, p_fingerprint text, p_content text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  j jsonb; v_fp text; v_key text; v_conf numeric; v_reason text; v_case uuid; s public.cms_link_suggestions%rowtype;
  v_auto boolean := false; v_n int; v_need numeric; v_dropped int := 0;
begin
  select md5('v3|' || string_agg(x.case_id::text || ':' || x.score, ',' order by x.score desc, x.case_id)), count(*) into v_fp, v_n
    from public.cms_link_suggestions x where x.ticket_id = p_ticket and x.status = 'pending';
  if v_fp is distinct from p_fingerprint then return jsonb_build_object('ok', false, 'ticket', p_ticket, 'result', 'candidates changed, will be checked again'); end if;
  begin j := p_content::jsonb; exception when others then j := null; end;
  if j is null or jsonb_typeof(j) <> 'object' or not (j ? 'match') then
    update public.cms_link_suggestions set ai_verdict = 'unsure', ai_confidence = null, ai_reason = 'The AI check did not return a usable answer.',
           ai_checked_at = now(), ai_fingerprint = p_fingerprint where ticket_id = p_ticket and status = 'pending';
    return jsonb_build_object('ok', false, 'ticket', p_ticket, 'result', 'unusable answer');
  end if;
  v_key := nullif(nullif(j->>'match', ''), 'null');
  begin v_conf := least(1, greatest(0, coalesce(nullif(j->>'confidence', '')::numeric, 0))); exception when others then v_conf := 0; end;
  v_reason := left(coalesce(j->>'reason', ''), 400);
  if v_key ~ '^c[1-6]$' then
    select c.case_id into v_case from (select x.case_id, row_number() over (order by x.score desc, x.case_id) rn
      from public.cms_link_suggestions x where x.ticket_id = p_ticket and x.status = 'pending') c where c.rn = substr(v_key, 2)::int;
  end if;

  update public.cms_link_suggestions set
    ai_verdict = (case when v_case is null then 'no_match'
                       when case_id = v_case then (case when v_conf >= 0.6 then 'match' else 'unsure' end) else 'no_match' end),
    ai_confidence = (case when case_id = v_case then v_conf end),
    ai_reason = (case when v_case is null or case_id = v_case then v_reason end),
    ai_checked_at = now(), ai_fingerprint = p_fingerprint
  where ticket_id = p_ticket and status = 'pending';

  if v_case is not null then
    select * into s from public.cms_link_suggestions where ticket_id = p_ticket and case_id = v_case;
    v_need := 0.95;
    if s.tier in ('strong', 'medium') or v_n = 1 then v_need := 0.9; end if;
    if (coalesce((s.checks->>'named')::boolean, false) or (s.checks->>'member' is distinct from 'mismatch' and s.checks->>'claim_numbers' is distinct from 'differ')) and v_conf >= v_need then
      update public.cms_link_suggestions set status = 'accepted', decided_by = 'AI check', decided_at = now(), updated_at = now() where id = s.id;
      perform public.cms_link_ticket(p_ticket);
      insert into public.cms_audit_log (actor, action, case_id, target, detail)
      values ('AI check', 'link_ticket_ai', v_case, p_ticket::text, jsonb_build_object('confidence', v_conf, 'reason', v_reason, 'tier', s.tier, 'candidates', v_n));
      v_auto := true;
    end if;
  end if;

  if not v_auto then
    update public.cms_link_suggestions set status = 'rejected', decided_by = 'AI check', decided_at = now(), updated_at = now()
     where ticket_id = p_ticket and status = 'pending' and tier = 'weak' and ai_verdict = 'no_match';
    get diagnostics v_dropped = row_count;
    if v_case is not null and v_conf <= 0.3 then
      update public.cms_link_suggestions zs set status = 'rejected', decided_by = 'AI check', decided_at = now(), updated_at = now()
       where zs.ticket_id = p_ticket and zs.case_id = v_case and zs.status = 'pending' and zs.checks->>'member' = 'mismatch';
      if found then
        v_dropped := v_dropped + 1;
        insert into public.cms_audit_log (actor, action, case_id, target, detail)
        values ('AI check', 'reject_link_suggestion', v_case, p_ticket::text, jsonb_build_object('why', 'ai_and_member_disagree', 'confidence', v_conf, 'reason', v_reason));
      end if;
    end if;
    if v_dropped > 0 and exists (select 1 from public.cms_link_suggestions zw where zw.ticket_id = p_ticket and zw.tier = 'weak' and zw.decided_by = 'AI check' and zw.decided_at = now()) then
      insert into public.cms_audit_log (actor, action, target, detail)
      values ('AI check', 'dismiss_link_suggestions', p_ticket::text, jsonb_build_object('dismissed', v_dropped, 'reason', v_reason));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'ticket', p_ticket, 'match', v_case, 'confidence', v_conf, 'linked', v_auto, 'dismissed', v_dropped);
end
$function$
;

CREATE OR REPLACE FUNCTION public.cms_link_candidates(p_ticket bigint)
 RETURNS TABLE(case_id uuid, score integer, tier text, signals jsonb, checks jsonb, auto_ok boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with t as (
    select k.*, public.cms_person_key(k) as pkey, public.cms_personal_email(k) as pmail,
           ' ' || btrim(regexp_replace(lower(coalesce(k.subject, '') || ' ' ||
               coalesce((select left(e.body_text, 3000) from public.cms_events e where e.source = 'freshdesk' and e.source_id = 'ticket:' || k.ticket_id), '') || ' ' ||
               coalesce((select left(string_agg(e.body_text, ' '), 2000) from public.cms_events e where e.ticket_id = k.ticket_id and e.is_private), '')),
             '[^a-z]+', ' ', 'g')) || ' ' as txt
    from public.cms_fd_tickets k where k.ticket_id = p_ticket),
  my as (select r.kind, r.value, r.origin from public.cms_ticket_refs r where r.ticket_id = p_ticket),
  specific as (
    select m.kind, m.value from my m
    where m.kind <> 'ticket'
      and (select count(distinct r.ticket_id) from public.cms_ticket_refs r where r.kind = m.kind and r.value = m.value) <= case m.kind when 'crm' then 4 when 'portal_case' then 60 else 8 end
    group by 1, 2
  ),
  blocked as (
    select l.case_id from public.cms_case_links l
     where l.target_type = 'fd_ticket' and l.target_id = p_ticket::text and l.method = 'manual' and l.status = 'unlinked'
    union
    select s.case_id from public.cms_link_suggestions s where s.ticket_id = p_ticket and s.status = 'rejected'
  ),
  ev as (
    select o.case_id, 'ticket'::text as kind, 100 as w,
           'Ticket #' || o.ticket_id || ' is named in this ticket''s ' || case m.origin when 'note' then 'internal note' else m.origin end as signal
      from my m join public.cms_fd_tickets o on m.kind = 'ticket' and o.ticket_id = case when m.kind = 'ticket' then m.value::bigint end
    union all
    select o.case_id, 'ticket', 100,
           'This ticket''s number is named in the ' || case r.origin when 'note' then 'internal note' else r.origin end || ' of ticket #' || o.ticket_id
      from public.cms_ticket_refs r join public.cms_fd_tickets o on o.ticket_id = r.ticket_id
     where r.kind = 'ticket' and r.value = p_ticket::text and r.ticket_id <> p_ticket
    union all
    select o.case_id, m.kind,
           case when m.kind = 'crm' then 60
                when m.origin in ('field', 'subject') and r.origin in ('field', 'subject') then 95
                when m.origin in ('field', 'subject') or r.origin in ('field', 'subject') then 88
                else 70 end,
           'Same ' || case m.kind when 'claim_no' then 'claim number' when 'aya_claim' then 'insurer claim number'
                                  when 'aya_case' then 'insurer case number' when 'portal_case' then 'provider portal case number' else 'CRM reference' end
             || ' ' || m.value || ' (' || case m.origin when 'note' then 'internal note' when 'body' then 'message' else m.origin end
             || ' here, ' || case r.origin when 'note' then 'internal note' when 'body' then 'message' else r.origin end || ' on ticket #' || o.ticket_id || ')'
      from my m
      join specific sp on sp.kind = m.kind and sp.value = m.value
      join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value and r.ticket_id <> p_ticket
      join public.cms_fd_tickets o on o.ticket_id = r.ticket_id
    union all
    select s.case_id, 'ai', 120, 'AI match, ' || round(coalesce(s.ai_confidence, 0) * 100) || '% sure: ' || coalesce(s.ai_reason, '')
      from public.cms_link_suggestions s where s.ticket_id = p_ticket and s.status = 'accepted' and s.decided_by = 'AI check'
  ),
  strong as (
    select e.case_id, (max(e.w) + least(6, 3 * (count(distinct e.kind) - 1)))::int as score,
           (select jsonb_agg(z.signal) from (select distinct e2.signal from ev e2 where e2.case_id = e.case_id order by 1 limit 6) z) as signals
    from ev e join public.cms_cases c on c.id = e.case_id cross join t
    where c.insurer_key is not distinct from t.insurer_key and e.case_id not in (select b.case_id from blocked b)
    group by e.case_id
  ),
  -- how many tickets each sender address has, counted once (a mailbox with more than 20 tickets is shared, not a person)
  mc as (select z.requester_email, count(*) as n from public.cms_fd_tickets z where z.requester_email is not null group by 1),
  prim as (
    select p.ticket_id, p.case_id, p.fd_created_at, p.policy_key, p.member_key,
           coalesce(p.member_key, case when p.requester_email is not null and mc.n <= 20 then p.requester_key end) as pkey,
           case when p.requester_email is not null and mc.n <= 20 then lower(p.requester_email) end as pmail
    from public.cms_fd_tickets p cross join t left join mc on mc.requester_email = p.requester_email
    where t.ticket_role <> 'primary'
      and p.ticket_role = 'primary' and p.ticket_id <> t.ticket_id and p.case_id is not null and p.case_id is distinct from t.case_id
      and p.insurer_key is not distinct from t.insurer_key
      and t.fd_created_at between p.fd_created_at - interval '3 days' and p.fd_created_at + interval '270 days'
  ),
  weak as (
    select w.case_id, w.score, w.signals from (
      select distinct on (p.case_id) p.case_id,
             (case when x.same_name and x.same_mail then 50 when x.same_mail then 45 when x.in_text then 44 else 40 end
              + case when p.policy_key is not null and p.policy_key = t.policy_key then 8 else 0 end)::int as score,
             jsonb_build_array(case when x.same_name and x.same_mail then 'Same person and sender email as'
                                    when x.same_mail then 'Same sender email as'
                                    when x.same_name then 'Same person name as'
                                    else 'This ticket''s text names the member of' end
                               || ' ticket #' || p.ticket_id || ', opened ' || to_char(p.fd_created_at at time zone 'Asia/Yangon', 'DD Mon YYYY')
                               || case when p.policy_key is not null and p.policy_key = t.policy_key then '; same policy number' else '' end) as signals,
             abs(extract(epoch from (t.fd_created_at - p.fd_created_at))) as gap
      from prim p cross join t
      cross join lateral (select coalesce(p.pkey = t.pkey or extensions.similarity(p.pkey, t.pkey) >= 0.8, false) as same_name,
                                 coalesce(p.pmail = t.pmail, false) as same_mail,
                                 coalesce(length(p.member_key) >= 8 and position(' ' in p.member_key) > 0
                                          and position(' ' || p.member_key || ' ' in t.txt) > 0, false) as in_text) x
      where (x.same_name or x.same_mail or x.in_text)
        and p.case_id not in (select b.case_id from blocked b) and p.case_id not in (select s.case_id from strong s)
      order by p.case_id, (x.same_name and x.same_mail) desc, x.same_mail desc, x.in_text desc, abs(extract(epoch from (t.fd_created_at - p.fd_created_at)))
    ) w order by w.score desc, w.gap limit 5
  ),
  allc as (select s.case_id, s.score, s.signals from strong s union all select w.case_id, w.score, w.signals from weak w),
  chk as (
    select a.case_id, a.score, a.signals,
      coalesce((select bool_or(o.ticket_role = 'primary') from public.cms_fd_tickets o where o.case_id = a.case_id and o.ticket_id <> p_ticket), false) as has_primary,
      (select case when bool_or(public.cms_name_match(public.cms_person_key(o), t.pkey) = 'match') then 'match'
                   when t.member_key is not null and count(o.member_key) > 0 then 'mismatch'
                   else 'unknown' end
         from public.cms_fd_tickets o where o.case_id = a.case_id and o.ticket_id <> p_ticket) as member,
      (select case
          when exists (select 1 from my m join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value join public.cms_fd_tickets o on o.ticket_id = r.ticket_id where m.kind in ('claim_no', 'aya_claim', 'aya_case') and o.case_id = a.case_id and o.ticket_id <> p_ticket) then 'agree'
          when not exists (select 1 from my m where m.origin in ('field', 'subject') and m.kind in ('claim_no', 'aya_claim', 'aya_case'))
            or not exists (select 1 from public.cms_ticket_refs r join public.cms_fd_tickets o on o.ticket_id = r.ticket_id
                           where o.case_id = a.case_id and o.ticket_id <> p_ticket and r.origin in ('field', 'subject') and r.kind in ('claim_no', 'aya_claim', 'aya_case')) then 'not comparable'
          when exists (select 1 from my m join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value and r.origin in ('field', 'subject')
                         join public.cms_fd_tickets o on o.ticket_id = r.ticket_id
                        where m.origin in ('field', 'subject') and m.kind in ('claim_no', 'aya_claim', 'aya_case') and o.case_id = a.case_id and o.ticket_id <> p_ticket) then 'agree'
          when exists (select 1 from (select distinct m.kind from my m where m.origin in ('field', 'subject') and m.kind in ('claim_no', 'aya_claim', 'aya_case')) mk
                        where exists (select 1 from public.cms_ticket_refs r join public.cms_fd_tickets o on o.ticket_id = r.ticket_id
                                       where o.case_id = a.case_id and o.ticket_id <> p_ticket and r.origin in ('field', 'subject') and r.kind = mk.kind)) then 'differ'
          else 'not comparable' end) as claim_numbers,
      (select min(abs(extract(epoch from (o.fd_created_at - t.fd_created_at)) / 86400))::int
         from public.cms_fd_tickets o where o.case_id = a.case_id and o.ticket_id <> p_ticket) as days_apart,
      exists (select 1 from ev e where e.case_id = a.case_id and e.kind = 'ticket') as named
    from allc a cross join t
  )
  select c.case_id, c.score,
         case when c.score >= 80 then 'strong' when c.score >= 55 then 'medium' else 'weak' end,
         coalesce(c.signals, '[]'::jsonb),
         jsonb_build_object('member', c.member, 'claim_numbers', c.claim_numbers, 'has_primary', c.has_primary, 'days_apart', c.days_apart, 'named', c.named,
                            'same_insurer', true),
         (c.score >= 80 and (c.named or (c.member <> 'mismatch' and c.claim_numbers <> 'differ')) and coalesce(c.days_apart, 0) <= 540
          and ((select ticket_role from t) <> 'primary' or not c.has_primary or c.score >= 90))
  from chk c
$function$
;

CREATE OR REPLACE FUNCTION public.cms_link_ticket_v2(p_ticket bigint, p_depth integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  k public.cms_fd_tickets%rowtype;
  v_old uuid; v_case uuid; v_target uuid;
  v_is_anchor boolean := false; v_others int := 0;
  v_c jsonb; v_best jsonb; v_second jsonb; x jsonb;
  v_signal text; v_status text := 'linked'; v_checks jsonb;
  v_merge boolean := false; v_pull uuid; v_blocked boolean := false;
  v_keep uuid[] := '{}'; o record;
begin
  if not exists (select 1 from public.cms_fd_tickets where ticket_id = p_ticket) then
    return jsonb_build_object('ticket', p_ticket, 'result', 'not found');
  end if;
  perform public.cms_extract_refs(p_ticket);
  select * into k from public.cms_fd_tickets where ticket_id = p_ticket;
  v_old := k.case_id;
  if v_old is not null then
    v_is_anchor := exists (select 1 from public.cms_cases c where c.id = v_old and c.case_ref = 'MM-' || p_ticket);
    select count(*) into v_others from public.cms_fd_tickets z where z.case_id = v_old and z.ticket_id <> p_ticket;
  end if;

  select l.case_id into v_case from public.cms_case_links l
   where l.target_type = 'fd_ticket' and l.target_id = p_ticket::text and l.method = 'manual' and l.status = 'linked'
   order by l.linked_at desc limit 1;
  if v_case is not null then v_signal := 'manual'; v_checks := jsonb_build_object('layer', 'Linked by a person'); end if;

  select coalesce(jsonb_agg(to_jsonb(c) order by c.score desc, c.case_id), '[]'::jsonb) into v_c from public.cms_link_candidates(p_ticket) c;

  if v_case is null then
    select e.x into v_best from jsonb_array_elements(v_c) e(x) where (e.x->>'auto_ok')::boolean order by (e.x->>'score')::int desc, e.x->>'case_id' limit 1;
    if v_best is not null then
      select e.x into v_second from jsonb_array_elements(v_c) e(x)
       where (e.x->>'auto_ok')::boolean and e.x->>'case_id' <> v_best->>'case_id' order by (e.x->>'score')::int desc limit 1;
      if v_second is not null and (v_best->>'score')::int - (v_second->>'score')::int < 10 then
        -- the same claim sitting in two cases is not a conflict: take the case with the oldest claim ticket
        if exists (select 1 from jsonb_array_elements(v_c) e(x)
                    where (e.x->>'auto_ok')::boolean and (v_best->>'score')::int - (e.x->>'score')::int < 10
                      and not exists (select 1 from public.cms_ticket_refs m join public.cms_ticket_refs r on r.kind = m.kind and r.value = m.value
                                        join public.cms_fd_tickets zt on zt.ticket_id = r.ticket_id
                                       where m.ticket_id = p_ticket and m.kind in ('aya_case', 'aya_claim', 'claim_no', 'portal_case')
                                         and zt.case_id = (e.x->>'case_id')::uuid and zt.ticket_id <> p_ticket)) then
          v_status := 'conflict'; v_best := null;
        else
          select e.x into v_best from jsonb_array_elements(v_c) e(x)
           where (e.x->>'auto_ok')::boolean and (v_best->>'score')::int - (e.x->>'score')::int < 10
           order by (select min(zt.fd_created_at) from public.cms_fd_tickets zt where zt.case_id = (e.x->>'case_id')::uuid and zt.ticket_role = 'primary') nulls last,
                    e.x->>'case_id' limit 1;
        end if;
      end if;
    end if;
    if v_best is not null then
      v_target := (v_best->>'case_id')::uuid;
      if v_target = v_old then
        v_case := v_old;
      elsif v_is_anchor and v_others > 0 then
        if k.ticket_role <> 'primary' and (v_best->'checks'->>'has_primary')::boolean
           and not exists (select 1 from public.cms_fd_tickets z where z.case_id = v_old and z.ticket_role = 'primary') then
          v_case := v_target; v_merge := true;
        else
          v_blocked := true;
        end if;
      elsif k.ticket_role = 'primary' and not (v_best->'checks'->>'has_primary')::boolean and p_depth = 0 then
        v_pull := v_target;
      else
        v_case := v_target;
      end if;
      if v_case is not null then
        v_signal := v_best->'signals'->>0;
        v_checks := jsonb_build_object('layer', 'Matched automatically', 'score', v_best->'score', 'signals', v_best->'signals', 'checks', v_best->'checks');
      end if;
    end if;
  end if;

  if v_case is not null then
    perform 1 from public.cms_cases c where c.id = v_case for key share;
    if not found then
      -- target case was removed by a parallel relink: fall back to the ticket's own case
      v_case := null; v_signal := null; v_checks := null; v_merge := false;
    end if;
  end if;

  if v_case is null then
    if v_old is not null and v_is_anchor then
      perform 1 from public.cms_cases c where c.id = v_old for key share;
      if found then v_case := v_old; end if;
    end if;
    if v_case is null then
      insert into public.cms_cases (case_ref, claim_id, policy_no, member_name, member_phone, member_email, insurer_key, case_type, opened_at, created_via)
      values ('MM-' || p_ticket, k.claim_id, nullif(btrim(k.custom_fields->>'cf_policy_number'), ''),
              coalesce(nullif(btrim(k.custom_fields->>'cf_claimant_name'), ''), nullif(btrim(k.custom_fields->>'cf_member_name'), ''), k.requester_name),
              k.requester_phone, k.requester_email, k.insurer_key, k.ticket_type, k.fd_created_at, 'auto')
      on conflict (case_ref) do update set updated_at = now()
      returning id into v_case;
    end if;
    v_signal := 'own case';
    v_checks := case when v_status = 'conflict' then jsonb_build_object('layer', 'More than one case matches equally well, so nothing was linked')
                     when v_blocked then jsonb_build_object('layer', 'Matches another case that already holds tickets, so a person should confirm')
                     else null end;
  end if;

  update public.cms_fd_tickets set case_id = v_case,
         link_method = case when v_signal = 'manual' then 'manual' else 'auto' end,
         link_status = case when v_status = 'conflict' then 'conflict'
                            when v_signal = 'own case' and ticket_role <> 'primary' then 'unlinked' else 'linked' end,
         link_reason = v_signal, link_checks = v_checks
   where ticket_id = p_ticket;
  update public.cms_events set case_id = v_case where ticket_id = p_ticket and case_id is distinct from v_case;

  if v_signal not in ('manual', 'own case') then
    insert into public.cms_case_links (case_id, target_type, target_id, method, status, match_signal, reason, linked_by)
    values (v_case, 'fd_ticket', p_ticket::text, 'auto', 'linked', left(v_signal, 300), 'score ' || (v_best->>'score'), 'linker')
    on conflict (case_id, target_type, target_id) do update set status = excluded.status, match_signal = excluded.match_signal,
        reason = excluded.reason, linked_at = now()
    where public.cms_case_links.method = 'auto';
  end if;

  if v_merge then
    update public.cms_events e set case_id = v_case from public.cms_fd_tickets z where z.case_id = v_old and e.ticket_id = z.ticket_id;
    update public.cms_fd_tickets set case_id = v_case, link_method = 'auto', link_status = 'linked',
           link_reason = 'Came with ticket #' || p_ticket,
           link_checks = jsonb_build_object('layer', 'Moved together with ticket #' || p_ticket || ', which it was already linked to')
     where case_id = v_old;
    update public.cms_case_links l set case_id = v_case
     where l.case_id = v_old and l.method = 'manual' and l.status = 'linked'
       and not exists (select 1 from public.cms_case_links l2 where l2.case_id = v_case and l2.target_type = l.target_type and l2.target_id = l.target_id);
  end if;

  if v_old is not null and v_old <> v_case then
    if not exists (select 1 from public.cms_fd_tickets z where z.case_id = v_old)
       and not exists (select 1 from public.cms_case_links l where l.case_id = v_old and l.method = 'manual') then
      -- lock first (waits for parallel links to this case), then re-check it is still empty
      perform 1 from public.cms_cases c where c.id = v_old for update;
      if found and not exists (select 1 from public.cms_fd_tickets z where z.case_id = v_old)
         and not exists (select 1 from public.cms_case_links l where l.case_id = v_old and l.method = 'manual') then
        delete from public.cms_cases where id = v_old and created_via = 'auto';
      elsif found then
        perform public.cms_refresh_case(v_old);
      end if;
    else
      perform public.cms_refresh_case(v_old);
    end if;
  end if;

  for x in select e.x from jsonb_array_elements(v_c) e(x) loop
    if (x->>'case_id')::uuid = v_case or not exists (select 1 from public.cms_cases c where c.id = (x->>'case_id')::uuid) then continue; end if;
    if v_signal <> 'own case' then continue; end if;
    if k.ticket_role = 'primary' and x->>'tier' <> 'strong' then continue; end if;
    v_keep := v_keep || (x->>'case_id')::uuid;
    insert into public.cms_link_suggestions (ticket_id, case_id, score, tier, signals, checks)
    values (p_ticket, (x->>'case_id')::uuid, (x->>'score')::int, x->>'tier', x->'signals', x->'checks')
    on conflict (ticket_id, case_id) do update set score = excluded.score, tier = excluded.tier, signals = excluded.signals,
        checks = excluded.checks, updated_at = now(),
        status = case when public.cms_link_suggestions.status = 'superseded' then 'pending' else public.cms_link_suggestions.status end;
  end loop;
  update public.cms_link_suggestions set status = 'superseded', updated_at = now()
   where ticket_id = p_ticket and status = 'pending' and not (case_id = any(v_keep));

  update public.cms_cases c set claim_id = k.claim_id where c.id = v_case and c.claim_id is null and k.claim_id is not null;
  perform public.cms_refresh_case(v_case);

  if v_pull is not null then
    for o in select z.ticket_id from public.cms_fd_tickets z join public.cms_cases c on c.id = z.case_id
              where z.case_id = v_pull order by (c.case_ref = 'MM-' || z.ticket_id), z.fd_created_at loop
      perform public.cms_link_ticket_v2(o.ticket_id, 1);
    end loop;
    perform public.cms_refresh_case(v_case);
  end if;

  return jsonb_build_object('ticket', p_ticket, 'case', v_case, 'signal', v_signal, 'status', v_status,
                            'suggestions', coalesce(array_length(v_keep, 1), 0));
end
$function$
;

CREATE OR REPLACE FUNCTION public.cms_merge_cases(p_keep uuid, p_drop uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

revoke all on function public.cms_extract_refs(bigint), public.cms_link_candidates(bigint), public.cms_link_ticket_v2(bigint, integer),
  public.cms_link_ai_save(bigint, text, text), public.cms_merge_cases(uuid, uuid, text) from public, anon, authenticated;

-- Three older trigger functions were still callable by signed-out roles. They only run as triggers; close them like the rest.
revoke all on function public.cms_cases_ai_sync(), public.cms_events_noise(), public.cms_fd_untyped_role() from public, anon, authenticated;
