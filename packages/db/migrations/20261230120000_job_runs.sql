-- The Cloud Run queue. One row is one piece of work (a render, a publish or
-- a dub) and its retries; a Cloud Run execution claims it by id + token. This
-- replaces pg-boss for jobs with runner = 'cloudrun'.
--
--   queued -> starting (claimed, execution requested) -> running -> done | failed
--   running -> queued again for a retry, with run_after in the future
--
-- `token` changes on every claim, so a container that starts late or was
-- given up on can no longer touch the row.
create table if not exists job_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id),
  job_id uuid not null references jobs(id) on delete cascade,
  kind text not null check (kind in ('full', 'publish', 'dub')),
  size text not null default 'standard' check (size in ('standard', 'long')),
  payload jsonb not null default '{}'::jsonb,
  state text not null default 'queued'
    check (state in ('queued', 'starting', 'running', 'done', 'failed', 'cancelled')),
  attempt integer not null default 0,
  max_attempts integer not null default 3,
  run_after timestamptz not null default now(),
  token uuid,
  execution text,
  heartbeat_at timestamptz,
  error jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists idx_job_runs_job on job_runs (job_id);
create index if not exists idx_job_runs_active on job_runs (state, run_after)
  where state in ('queued', 'starting', 'running');
-- A job renders or posts in one place at a time. Dubs are separate work on a
-- finished job, and may overlap.
create unique index if not exists uq_job_runs_one_active on job_runs (job_id)
  where kind in ('full', 'publish') and state in ('queued', 'starting', 'running');

-- No policies: only the service role (API, runs) reads or writes it.
alter table job_runs enable row level security;

-- Moves the job p_from -> dispatched and queues its run, or does neither.
-- Returns null when the job wasn't in p_from (someone else moved it first).
-- A retry already waiting for this job is replaced; one that is starting or
-- running makes the call fail, and the job's status rolls back with it.
create or replace function enqueue_run(
  p_job_id uuid,
  p_kind text,
  p_from text default 'queued',
  p_payload jsonb default '{}'::jsonb,
  p_size text default 'standard'
) returns uuid
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_org uuid;
  v_run uuid;
begin
  if p_kind = 'dub' then
    select org_id into v_org from jobs where id = p_job_id;
  else
    update jobs
      set status = 'dispatched', runner = 'cloudrun', error = null, updated_at = now()
      where id = p_job_id and status = p_from
      returning org_id into v_org;
  end if;
  if v_org is null then
    return null;
  end if;

  if p_kind <> 'dub' then
    update job_runs
      set state = 'cancelled', finished_at = now(), updated_at = now()
      where job_id = p_job_id and kind in ('full', 'publish') and state = 'queued';
  end if;

  insert into job_runs (org_id, job_id, kind, size, payload)
    values (v_org, p_job_id, p_kind, p_size, p_payload)
    returning id into v_run;
  return v_run;
end $$;

-- Claims the runs that may start now, oldest first, within the two limits.
-- The lock makes counting and claiming one step across API instances; the
-- update checks the state again in case a cancel got there first.
create or replace function claim_due_runs(p_max_renders integer, p_max_publishes integer)
returns setof job_runs
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_renders integer;
  v_publishes integer;
begin
  perform pg_advisory_xact_lock(hashtext('job_runs.claim_due_runs'));
  select p_max_renders - count(*) filter (where kind <> 'publish'),
         p_max_publishes - count(*) filter (where kind = 'publish')
    into v_renders, v_publishes
    from job_runs where state in ('starting', 'running');

  return query
    with picked as (
      (select id from job_runs
        where state = 'queued' and run_after <= now() and kind <> 'publish'
        order by run_after, created_at
        limit greatest(v_renders, 0))
      union all
      (select id from job_runs
        where state = 'queued' and run_after <= now() and kind = 'publish'
        order by run_after, created_at
        limit greatest(v_publishes, 0))
    )
    update job_runs r
      set state = 'starting', token = gen_random_uuid(), attempt = r.attempt + 1,
          execution = null, heartbeat_at = null, started_at = null, updated_at = now()
      from picked where r.id = picked.id and r.state = 'queued'
      returning r.*;
end $$;

-- Runs whose container is gone. With p_run + p_token: that one, reported by
-- the container itself as it is being stopped. Without: every run that never
-- started, or stopped sending heartbeats, before p_stale_before.
--
-- A run that never started is queued again. A render or dub that died is
-- retried while attempts remain. One that died after it began posting is
-- never retried: the post may already be out, so a person has to look. That
-- covers a full run too, since a job without a review gate posts in the same
-- run as its render. A run whose job had already moved on is just closed.
create or replace function settle_dead_runs(
  p_stale_before timestamptz default null,
  p_run uuid default null,
  p_token uuid default null
) returns table (run_id uuid, job_id uuid, kind text, retrying boolean, error jsonb)
language plpgsql
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  r job_runs;
  v_status text;
  v_job_error jsonb;
  v_posting boolean;
  v_retry boolean;
  v_error jsonb;
begin
  for r in
    select * from job_runs j
      where case
        when p_run is not null then j.id = p_run and j.token = p_token and j.state = 'running'
        else (j.state = 'starting' and j.updated_at < p_stale_before)
          or (j.state = 'running' and j.heartbeat_at < p_stale_before)
      end
      for update skip locked
  loop
    select j.status, j.error into v_status, v_job_error from jobs j where j.id = r.job_id;
    if r.kind <> 'dub' and v_status not in ('dispatched', 'running', 'failed') then
      update job_runs set
        state = case when v_status = 'cancelled' then 'cancelled' else 'done' end,
        token = null, finished_at = now(), updated_at = now()
        where id = r.id;
      continue;
    end if;

    v_posting := r.state = 'running' and r.kind <> 'dub' and (r.kind = 'publish' or exists (
      select 1 from job_stages s
        where s.job_id = r.job_id and s.stage_name = 'publish' and s.started_at >= r.started_at));
    v_retry := r.attempt < r.max_attempts and not v_posting
      and not (v_status = 'failed' and v_job_error->>'retryable' = 'false');
    v_error := jsonb_build_object(
      'stage', case when v_posting then 'publish' else 'worker' end,
      'error', case
        when r.state = 'starting' then 'The run never started on Cloud Run'
        when v_posting then
          'The run stopped while posting. Check the page before retrying: the post may already be live'
        when p_run is not null then 'The run was stopped before it finished'
        else 'No heartbeat from the run; it likely crashed or ran out of memory'
      end,
      'retryable', v_retry);

    update job_runs set
      state = case when v_retry then 'queued' else 'failed' end,
      run_after = now(), token = null, error = v_error, updated_at = now(),
      finished_at = case when v_retry then null else now() end
      where id = r.id;

    -- A run that never started leaves its job dispatched for the next try.
    if r.kind <> 'dub' and not (r.state = 'starting' and v_retry) then
      update jobs set status = 'failed', error = v_error, updated_at = now()
        where id = r.job_id and status in ('dispatched', 'running');
    end if;

    run_id := r.id; job_id := r.job_id; kind := r.kind; retrying := v_retry; error := v_error;
    return next;
  end loop;
end $$;

revoke all on function enqueue_run(uuid, text, text, jsonb, text) from public, anon, authenticated;
revoke all on function claim_due_runs(integer, integer) from public, anon, authenticated;
revoke all on function settle_dead_runs(timestamptz, uuid, uuid) from public, anon, authenticated;
grant execute on function enqueue_run(uuid, text, text, jsonb, text) to service_role;
grant execute on function claim_due_runs(integer, integer) to service_role;
grant execute on function settle_dead_runs(timestamptz, uuid, uuid) to service_role;
