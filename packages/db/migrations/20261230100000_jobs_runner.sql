-- Which system runs a job: 'vm' (the always-on worker) or 'cloudrun'. Both
-- share this database while the engine moves to Cloud Run, and each one's
-- scans (held posts now due, stale heartbeats) must leave the other's jobs
-- alone.
alter table jobs add column if not exists runner text not null default 'vm'
  check (runner in ('vm', 'cloudrun'));
