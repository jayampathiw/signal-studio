-- The engine's timers. They do nothing until two Vault secrets exist, added
-- by hand because this repo is public (docs/deployment.md):
--   engine_api_url      the Cloud Run service's address, no trailing slash
--   engine_tick_secret  the same value as the API's TICK_SECRET
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net;

create or replace function engine_call(p_path text) returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'engine_api_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets
    where name = 'engine_tick_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url || p_path,
    headers := jsonb_build_object('content-type', 'application/json', 'x-tick-secret', v_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
end $$;
revoke all on function engine_call(text) from public, anon, authenticated;

-- Every minute when something is due, and every 5 minutes regardless: that
-- call is also the heartbeat Healthchecks watches.
select cron.schedule('engine-tick', '* * * * *', $$
  select public.engine_call('/internal/tick')
    where extract(minute from now())::int % 5 = 0 or public.engine_tick_due()
$$);

select cron.schedule('engine-housekeeping', '15 */6 * * *', $$
  select public.engine_call('/internal/housekeeping')
$$);

select cron.schedule('engine-cron-history', '40 3 * * *', $$
  delete from cron.job_run_details where end_time < now() - interval '3 days'
$$);
