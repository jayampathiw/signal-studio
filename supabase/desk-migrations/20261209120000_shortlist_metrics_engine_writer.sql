-- Desk DB (nnxtvbolhuvihlpwppbj), not the engine DB: this folder is outside
-- supabase/migrations on purpose, since the CLI here is linked to the engine
-- project. Apply with `supabase db query --linked --project-ref
-- nnxtvbolhuvihlpwppbj -f <this file>`.
--
-- News pipeline steps 1.2/1.3: the engine worker writes post links and view
-- numbers onto shortlist rows it posted (matched on signal_job_id), as its
-- own least-privilege role. The role is created without a password; the
-- owner sets one by hand (ALTER ROLE engine_writer WITH LOGIN PASSWORD ...)
-- and puts the pooler URL in the VPS deploy.env as DESK_DATABASE_URL.

alter table public.shortlist
  add column if not exists views_24h integer,
  add column if not exists views_7d integer,
  add column if not exists plays integer,
  add column if not exists avg_watch_time_s numeric(8, 2),
  add column if not exists reactions integer,
  add column if not exists comments integer,
  add column if not exists shares integer,
  add column if not exists metrics_updated_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'engine_writer') then
    create role engine_writer nologin noinherit;
  end if;
end
$$;

grant usage on schema public to engine_writer;

revoke all on public.shortlist from engine_writer;
grant select (id, signal_job_id, published_at) on public.shortlist to engine_writer;
grant update (
  post_url,
  published_at,
  views_24h,
  views_7d,
  plays,
  avg_watch_time_s,
  reactions,
  comments,
  shares,
  metrics_updated_at
) on public.shortlist to engine_writer;

-- RLS is on and shortlist has no policies; these apply to engine_writer only.
drop policy if exists engine_writer_select on public.shortlist;
create policy engine_writer_select on public.shortlist
  for select to engine_writer
  using (signal_job_id is not null);

drop policy if exists engine_writer_update on public.shortlist;
create policy engine_writer_update on public.shortlist
  for update to engine_writer
  using (signal_job_id is not null)
  with check (signal_job_id is not null);
