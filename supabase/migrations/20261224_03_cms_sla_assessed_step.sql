-- Records when a claim passed the JD2 assessment, and works out "another ticket of this case is over the NOC limit" in one pass.
alter table public.cms_sla_signals add column if not exists assessed_at timestamptz;
do $do$
declare d text; n text;
begin
  select pg_get_functiondef('public.cms_sla_clocks(text,uuid)'::regprocedure) into d;
  if position('case_over' in d) = 0 then
    n := replace(d, 's.docs_at, s.approved_at,', $x$coalesce(bool_or(s.over_limit or k.ticket_role = 'noc') over (partition by coalesce(k.case_id::text, k.ticket_id::text)), false) as case_over, s.docs_at, s.approved_at,$x$);
    n := regexp_replace(n, '\), cs as \(.*?\), c as \(', '), c as (');
    n := replace(n, 'from t left join cs on cs.case_id = t.case_id', 'from t');
    n := replace(n, 't.over_limit or coalesce(cs.over_limit, false)', 't.case_over');
    if position('case_over' in n) = 0 or position('cs.' in n) > 0 or position('cs as' in n) > 0 then raise exception 'clocks anchor'; end if;
    execute n;
  end if;
  select pg_get_functiondef('public.cms_sla_refresh(int)'::regprocedure) into d;
  if position('assessed_at' in d) = 0 then
    n := replace(d, $a$as approved,$a$, $b$as approved,
             max(v.occurred_at) filter (where v.event_type = 'note' and v.body_text ilike '%passed the JD2 claims assessment%') as assessed,$b$);
    n := replace(n, 'docs_at, approved_at, first_out_at, log_sent_at, over_limit, patient_type, appointment, estimate)', 'docs_at, approved_at, first_out_at, log_sent_at, over_limit, patient_type, appointment, estimate, assessed_at)');
    n := replace(n, $a$nullif(replace(g.est, ',', ''), '')::numeric$a$, $b$nullif(replace(g.est, ',', ''), '')::numeric, g.assessed$b$);
    n := replace(n, 'estimate = excluded.estimate', 'estimate = excluded.estimate, assessed_at = excluded.assessed_at');
    if (length(n) - length(replace(n, 'assessed_at', ''))) / length('assessed_at') < 3 then raise exception 'refresh anchor'; end if;
    execute n;
  end if;
end $do$;
update public.cms_sla_signals s set assessed_at = x.a
from (select e.ticket_id, max(e.occurred_at) a from public.cms_events e where e.event_type = 'note' and e.occurred_at > '2026-06-01' and e.body_text ilike '%passed the JD2 claims assessment%' group by 1) x
where x.ticket_id = s.ticket_id;
