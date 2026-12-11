-- Myanmar CMS, 11 Dec 2026. Applied as cms_extract_refs_hash_claim_number and cms_link_candidates_faster.
-- (cms_case_drift_guard, section 5 of 20261211_01, was also applied on this day, with "create or replace trigger".)
--
-- 1. Replies to the claim acknowledgement email carry the claim number as "[#: 2610240086]".
--    cms_extract_refs gained one more pattern, placed after the "claim no ..." pattern:
--
--      select 'claim_no', m[1], s.origin
--        from src s, regexp_matches(s.txt, '#\s*:\s*(\d{10})(?!\d)', 'g') m
--        where s.origin <> 'field'
--
--    The rest of cms_extract_refs is unchanged from 20261204_01_cms_linking_v2.sql.
--    After the change, cms_link_ticket was re-run for every single-ticket case whose subject carries that form
--    (384 tickets) and for single tickets sharing a claim or insurer number with another case (35 tickets).
--
-- 2. Linking speed. Same matching rules. The normalised sender name is stored on the ticket and mailbox sizes are
--    counted once per call, instead of once per claim ticket. 3.2 s per ticket became 0.18 s.

alter table public.cms_fd_tickets add column if not exists requester_key text;

create or replace function public.cms_fd_requester_key() returns trigger
language plpgsql set search_path to '' as $$
begin
  new.requester_key := public.cms_norm_name(new.requester_name);
  return new;
end
$$;
revoke all on function public.cms_fd_requester_key() from public, anon, authenticated;
create or replace trigger cms_fd_requester_key_trg before insert or update of requester_name on public.cms_fd_tickets
  for each row execute function public.cms_fd_requester_key();

-- one-off backfill:
-- update public.cms_fd_tickets set requester_key = public.cms_norm_name(requester_name) where requester_name is not null and requester_key is null;

-- In cms_link_candidates only the "prim" part changed, and a "mc" part was added before it:
--
--   mc as (select z.requester_email, count(*) as n from public.cms_fd_tickets z where z.requester_email is not null group by 1),
--   prim as (
--     select p.ticket_id, p.case_id, p.fd_created_at, p.policy_key, p.member_key,
--            coalesce(p.member_key, case when p.requester_email is not null and mc.n <= 20 then p.requester_key end) as pkey,
--            case when p.requester_email is not null and mc.n <= 20 then lower(p.requester_email) end as pmail
--     from public.cms_fd_tickets p cross join t left join mc on mc.requester_email = p.requester_email
--     where ... (unchanged)
--   ),
--
-- This replaces public.cms_person_key(p) and public.cms_personal_email(p), which gave the same values but ran a
-- count and a name clean-up for every claim ticket in the window. The full function body is in the database
-- (pg_get_functiondef('public.cms_link_candidates'::regproc)); the 4 Dec base is not in this repo yet.
