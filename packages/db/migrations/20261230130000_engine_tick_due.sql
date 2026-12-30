-- Whether the API's tick has anything to do, so the every-minute cron only
-- wakes the API when it does. The conditions mirror apps/api/src/tick.ts.
create or replace function engine_tick_due() returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select exists (
      select 1 from job_runs where state = 'queued' and run_after <= now()
    ) or exists (
      select 1 from job_runs
        where (state = 'starting' and updated_at < now() - interval '10 minutes')
          or (state = 'running' and heartbeat_at < now() - interval '10 minutes')
    ) or exists (
      select 1 from jobs j
        left join lateral (
          select a.metadata->>'publishAt' as publish_at from artifacts a
            where a.job_id = j.id and a.kind = 'gate-approval' and a.metadata->>'publishAt' is not null
            order by a.created_at desc limit 1
        ) approval on true
        where j.runner = 'cloudrun' and j.status = 'awaiting_publish_time'
          and coalesce(approval.publish_at::timestamptz, now()) <= now()
    );
$$;
revoke all on function engine_tick_due() from public, anon, authenticated;
grant execute on function engine_tick_due() to service_role;
