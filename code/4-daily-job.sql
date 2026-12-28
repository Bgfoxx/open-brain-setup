-- OPEN BRAIN: switch on the daily document job
--
-- Run this AFTER the promote-sources function is deployed.
-- Change ONE thing first: put your own Project ID between the quotes below.
-- (Supabase > Project Settings > General > Project ID. It is 20 lowercase letters.)
-- When it works, the results say: Daily job is on

do $setup$
declare
  my_project_id text := 'PASTE-YOUR-PROJECT-ID-HERE';
  my_url text;
  existing_id uuid;
begin
  my_project_id := lower(trim(my_project_id));
  if my_project_id !~ '^[a-z0-9]{20}$' then
    raise exception 'Replace PASTE-YOUR-PROJECT-ID-HERE with your own Project ID (20 letters, no spaces), then run this again.';
  end if;
  my_url := 'https://' || my_project_id || '.supabase.co';

  select id into existing_id from vault.secrets where name = 'project_url';
  if existing_id is null then
    perform vault.create_secret(my_url, 'project_url');
  else
    perform vault.update_secret(existing_id, my_url);
  end if;
end;
$setup$;

-- Calls the daily job. It handles up to 20 document pieces each time.
create or replace function public.run_promotion()
returns bigint
language sql
security definer
set search_path = ''
as $function$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/promote-sources',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-trigger-token', (select decrypted_secret from vault.decrypted_secrets where name = 'promote_trigger_token')
    ),
    body := jsonb_build_object('limit', 20),
    timeout_milliseconds := 120000
  );
$function$;

revoke execute on function public.run_promotion() from public, anon, authenticated;

-- Every day at 12:30 UTC
select cron.schedule('promote-sources-daily', '30 12 * * *', 'select public.run_promotion();');

select 'Daily job is on' as result;
