-- 15 Dec 2026
-- Some Freshdesk messages hold characters that were decoded with the wrong character set before they reached
-- Freshdesk (a non-breaking space shows as a Chinese character, an apostrophe as two). Freshdesk's own API
-- returns them that way. This puts the intended character back in the CMS copy, on arrival and for stored rows.
-- Only runs that convert cleanly are changed, so real Chinese text is left exactly as it is.
create or replace function public.cms_fix_mojibake(p text)
returns text language plpgsql immutable set search_path to '' as $fn$
declare
  v_out text := p;
  v_run text;
  v_fix text;
begin
  if p is null or p !~ '[⺀-鿿豈-﫿]' then return p; end if;
  for v_run in
    select x from (select distinct (regexp_matches(p, '[⺀-鿿豈-﫿]+', 'g'))[1] as x) q order by length(x) desc
  loop
    begin
      v_fix := convert_from(convert_to(v_run, 'GBK'), 'UTF8');
    exception when others then
      continue;
    end;
    if v_fix ~ '[⺀-鿿豈-﫿]' or v_fix ~ '[\u0001-\u0008\u000e-\u001f]' then continue; end if;
    v_out := replace(v_out, v_run, replace(replace(v_fix, U&'\200B', ''), U&'\FEFF', ''));
  end loop;
  return v_out;
end
$fn$;
revoke all on function public.cms_fix_mojibake(text) from public, anon, authenticated;
grant execute on function public.cms_fix_mojibake(text) to service_role;

create or replace function public.cms_events_clean_text()
returns trigger language plpgsql set search_path to '' as $fn$
begin
  if new.body_text ~ '[⺀-鿿豈-﫿]' then new.body_text := public.cms_fix_mojibake(new.body_text); end if;
  if new.title ~ '[⺀-鿿豈-﫿]' then new.title := public.cms_fix_mojibake(new.title); end if;
  return new;
end
$fn$;
revoke all on function public.cms_events_clean_text() from public, anon, authenticated;

-- Named so it runs before the noise and redaction triggers.
create or replace trigger cms_events_clean_text_trg
  before insert or update of body_text, title on public.cms_events
  for each row execute function public.cms_events_clean_text();

create or replace function public.cms_fd_clean_subject()
returns trigger language plpgsql set search_path to '' as $fn$
begin
  if new.subject ~ '[⺀-鿿豈-﫿]' then new.subject := public.cms_fix_mojibake(new.subject); end if;
  return new;
end
$fn$;
revoke all on function public.cms_fd_clean_subject() from public, anon, authenticated;

create or replace trigger cms_fd_clean_subject_trg
  before insert or update of subject on public.cms_fd_tickets
  for each row execute function public.cms_fd_clean_subject();

-- Stored rows (the triggers above do the work; the message fingerprints are untouched, so no AI brief is redone).
update public.cms_events set body_text = body_text where body_text ~ '[⺀-鿿豈-﫿]';
update public.cms_events set title = title where title ~ '[⺀-鿿豈-﫿]';
update public.cms_fd_tickets set subject = subject where subject ~ '[⺀-鿿豈-﫿]';
update public.cms_cases set subject = public.cms_fix_mojibake(subject), member_name = public.cms_fix_mojibake(member_name)
 where subject ~ '[⺀-鿿豈-﫿]' or member_name ~ '[⺀-鿿豈-﫿]';
