import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';

import pg from 'pg';

/**
 * Applies every engine migration to a throwaway database (a superuser URL in
 * DESK_TEST_DATABASE_URL; CI starts one) and checks the queue's SQL
 * functions. Skipped when the variable isn't set.
 */

const adminUrl = process.env.DESK_TEST_DATABASE_URL;
const skip = adminUrl ? false : 'DESK_TEST_DATABASE_URL not set';
const DB = 'job_runs_test';
const MIGRATIONS = new URL('../../migrations/', import.meta.url);

let admin: pg.Client;
let pool: pg.Pool;
let orgId: string;
let projectId: string;

before(async () => {
  if (!adminUrl) return;
  admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`);
  await admin.query(`create database ${DB}`);
  await admin.query(`do $$ declare r text; begin
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if not exists (select 1 from pg_roles where rolname = r) then
        execute format('create role %I', r);
      end if;
    end loop;
  end $$`);
  const url = new URL(adminUrl);
  url.pathname = `/${DB}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await pool.query(`create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql as 'select null::uuid';
    create function auth.jwt() returns jsonb language sql as 'select null::jsonb'`);
  // These need pg_cron, pg_net and Vault, which only Supabase has.
  const files = (await readdir(MIGRATIONS)).filter(
    (f) => f.endsWith('.sql') && !/_(engine_cron|pg_net_schema)\.sql$/.test(f),
  );
  for (const file of files.sort()) {
    await pool.query(await readFile(new URL(file, MIGRATIONS), 'utf8'));
  }
  orgId = (await pool.query(`insert into orgs (slug, name) values ('o', 'O') returning id`)).rows[0]
    .id;
  projectId = (
    await pool.query(
      `insert into projects (org_id, slug, config) values ($1, 'p', '{}') returning id`,
      [orgId],
    )
  ).rows[0].id;
});

beforeEach(async () => {
  if (adminUrl) await pool.query('truncate job_runs, job_stages, job_log, artifacts, jobs cascade');
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

async function addJob(status = 'queued'): Promise<string> {
  const { rows } = await pool.query(
    `insert into jobs (org_id, project_id, manifest, status) values ($1, $2, '{}', $3) returning id`,
    [orgId, projectId, status],
  );
  return rows[0].id;
}
const enqueue = async (job: string, kind = 'full', from = 'queued'): Promise<string | null> =>
  (await pool.query('select enqueue_run($1, $2, $3) id', [job, kind, from])).rows[0].id;
const claim = async (renders = 2, publishes = 2) =>
  (await pool.query('select * from claim_due_runs($1, $2)', [renders, publishes])).rows;
const settleStale = async () =>
  (await pool.query(`select * from settle_dead_runs(now() - interval '10 minutes')`)).rows;
const getRun = async (id: string) =>
  (await pool.query('select * from job_runs where id = $1', [id])).rows[0];
const getJob = async (id: string) =>
  (await pool.query('select * from jobs where id = $1', [id])).rows[0];

// A run that began, and whose container then went silent 11 minutes ago.
async function silentRun(kind = 'full', jobStatus = 'running') {
  const job = await addJob();
  await enqueue(job, kind);
  const [run] = await claim();
  await pool.query(
    `update job_runs set state = 'running', started_at = now() - interval '20 minutes',
       heartbeat_at = now() - interval '11 minutes' where id = $1`,
    [run.id],
  );
  await pool.query('update jobs set status = $2 where id = $1', [job, jobStatus]);
  return { job, run };
}

test('enqueue_run: dispatches the job and queues its run, once', { skip }, async () => {
  const job = await addJob();
  const run = await enqueue(job);
  assert.ok(run);
  const row = await getJob(job);
  assert.deepEqual([row.status, row.runner], ['dispatched', 'cloudrun']);
  assert.equal(await enqueue(job), null, 'the job already left queued');
  assert.equal((await pool.query('select 1 from job_runs')).rowCount, 1);
});

test('enqueue_run: a retry already waiting is replaced', { skip }, async () => {
  const job = await addJob();
  const first = await enqueue(job);
  await pool.query(`update jobs set status = 'queued' where id = $1`, [job]);
  const second = await enqueue(job);
  assert.equal((await getRun(first!)).state, 'cancelled');
  assert.equal((await getRun(second!)).state, 'queued');
});

test('enqueue_run: refused while a run is active, and the job stays put', { skip }, async () => {
  const job = await addJob();
  await enqueue(job);
  await claim();
  await pool.query(`update jobs set status = 'queued' where id = $1`, [job]);
  await assert.rejects(enqueue(job), { code: '23505' });
  assert.equal((await getJob(job)).status, 'queued');
});

test('claim_due_runs: two at once never share a run or exceed the limit', { skip }, async () => {
  for (let i = 0; i < 5; i++) await enqueue(await addJob());
  const claims = await Promise.all([claim(), claim(), claim()]);
  const ids = claims.flat().map((r) => r.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(await claim(), []);
});

test('claim_due_runs: renders do not hold up publishes; later runs wait', { skip }, async () => {
  for (let i = 0; i < 3; i++) await enqueue(await addJob());
  await enqueue(await addJob(), 'publish');
  const later = await enqueue(await addJob(), 'publish');
  await pool.query(`update job_runs set run_after = now() + interval '1 hour' where id = $1`, [
    later,
  ]);
  const kinds = (await claim()).map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['full', 'full', 'publish']);
});

test('settle: a run that never started goes back with its old token dead', { skip }, async () => {
  const job = await addJob();
  await enqueue(job);
  const [first] = await claim();
  await pool.query(`update job_runs set updated_at = now() - interval '11 minutes'`);
  const [dead] = await settleStale();
  assert.equal(dead.retrying, true);
  assert.equal((await getJob(job)).status, 'dispatched');
  const [second] = await claim();
  assert.equal(second.id, first.id);
  assert.notEqual(second.token, first.token);
  assert.equal(second.attempt, 2);
});

test('settle: gives up on a run that never starts three times', { skip }, async () => {
  const job = await addJob();
  await enqueue(job);
  for (let i = 0; i < 3; i++) {
    await claim();
    await pool.query(`update job_runs set updated_at = now() - interval '11 minutes'`);
    await settleStale();
  }
  assert.deepEqual(await claim(), []);
  const row = await getJob(job);
  assert.equal(row.status, 'failed');
  assert.match(row.error.error, /never started/);
});

test('settle: a silent render fails its job and is retried', { skip }, async () => {
  const { job, run } = await silentRun();
  const [dead] = await settleStale();
  assert.equal(dead.retrying, true);
  assert.equal((await getJob(job)).status, 'failed');
  assert.equal((await getRun(run.id)).state, 'queued');
});

test('settle: a publish that died is never retried', { skip }, async () => {
  const { job, run } = await silentRun('publish');
  const [dead] = await settleStale();
  assert.equal(dead.retrying, false);
  assert.match(dead.error.error, /may already be live/);
  assert.equal((await getRun(run.id)).state, 'failed');
  assert.equal((await getJob(job)).status, 'failed');
  assert.deepEqual(await claim(), []);
});

test('settle: a full run that had begun posting is not retried either', { skip }, async () => {
  const { job, run } = await silentRun();
  await pool.query(
    `insert into job_stages (org_id, job_id, stage_name, output_id, status, started_at)
      values ($1, $2, 'publish', '', 'running', now() - interval '12 minutes')`,
    [orgId, job],
  );
  const [dead] = await settleStale();
  assert.equal(dead.retrying, false);
  assert.equal((await getRun(run.id)).state, 'failed');
});

test('settle: closes a run quietly when its job had moved on', { skip }, async () => {
  const review = await silentRun('full', 'awaiting_review:final_review');
  const cancelled = await silentRun('full', 'cancelled');
  assert.deepEqual(await settleStale(), []);
  assert.equal((await getRun(review.run.id)).state, 'done');
  assert.equal((await getRun(cancelled.run.id)).state, 'cancelled');
  assert.equal((await getJob(review.job)).status, 'awaiting_review:final_review');
});

test('settle: a job that failed for good is not retried', { skip }, async () => {
  const { job, run } = await silentRun('full', 'failed');
  await pool.query(`update jobs set error = '{"retryable": false}' where id = $1`, [job]);
  await settleStale();
  assert.equal((await getRun(run.id)).state, 'failed');
});

test('settle: a stopped container settles only its own run', { skip }, async () => {
  const { run } = await silentRun();
  const settle = (token: string) =>
    pool.query('select * from settle_dead_runs(null, $1, $2)', [run.id, token]);
  assert.equal((await settle('00000000-0000-0000-0000-000000000000')).rowCount, 0);
  assert.equal((await settle(run.token)).rowCount, 1);
});

test('engine_tick_due: only when a run or a held post is due', { skip }, async () => {
  const due = async () => (await pool.query('select engine_tick_due() due')).rows[0].due;
  const setRun = (sql: string) => pool.query(`update job_runs set ${sql}`);
  assert.equal(await due(), false);

  await enqueue(await addJob());
  assert.equal(await due(), true);
  await setRun(`run_after = now() + interval '1 minute'`);
  assert.equal(await due(), false);
  await setRun(`state = 'running', heartbeat_at = now()`);
  assert.equal(await due(), false);
  await setRun(`heartbeat_at = now() - interval '11 minutes'`);
  assert.equal(await due(), true);
  await pool.query('delete from job_runs');

  const job = await addJob('awaiting_publish_time');
  const approve = (publishAt: string) =>
    pool.query(
      `insert into artifacts (org_id, job_id, stage_name, kind, url, metadata)
        values ($1, $2, 'final_review', 'gate-approval', '', jsonb_build_object('publishAt', $3::text))`,
      [orgId, job, publishAt],
    );
  await approve(new Date(Date.now() - 60_000).toISOString());
  assert.equal(await due(), false, "the VM's own held posts are not ours");
  await pool.query(`update jobs set runner = 'cloudrun'`);
  assert.equal(await due(), true);
  await approve(new Date(Date.now() + 3_600_000).toISOString());
  assert.equal(await due(), false, 'the latest approval counts');
});

test('deleting a job removes its runs', { skip }, async () => {
  const job = await addJob();
  await enqueue(job);
  await pool.query('delete from jobs where id = $1', [job]);
  assert.equal((await pool.query('select 1 from job_runs')).rowCount, 0);
});

test('only the service role may call the functions', { skip }, async () => {
  const { rows } = await pool.query(`select p.proname, r.rolname
    from pg_proc p cross join pg_roles r
    where p.proname in ('enqueue_run', 'claim_due_runs', 'settle_dead_runs', 'engine_tick_due')
      and r.rolname in ('anon', 'authenticated')
      and has_function_privilege(r.oid, p.oid, 'execute')`);
  assert.deepEqual(rows, []);
});
