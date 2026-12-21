import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import pg from 'pg';

import { createConfirmDeskPost, createDeskQuery } from './desk.ts';
import { createConfirmDeskMetrics } from './views.ts';

/**
 * Applies the real desk migration to a throwaway Postgres (a superuser URL in
 * DESK_TEST_DATABASE_URL; CI starts one) and checks, logged in as
 * engine_writer, that it can only do what the worker needs. Skipped when the
 * variable isn't set.
 */

const adminUrl = process.env.DESK_TEST_DATABASE_URL;
const MIGRATION = new URL(
  '../../../supabase/desk-migrations/20261209120000_shortlist_metrics_engine_writer.sql',
  import.meta.url,
);
const LINKED = '11111111-1111-1111-1111-111111111111';
const UNLINKED = '22222222-2222-2222-2222-222222222222';

let admin: pg.Client;
let writerUrl: string;

before(async () => {
  if (!adminUrl) return;
  admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`
    drop table if exists public.shortlist, public.leads;
    do $$ begin
      if exists (select 1 from pg_roles where rolname = 'engine_writer') then
        drop owned by engine_writer;
        drop role engine_writer;
      end if;
    end $$;
    create table public.shortlist (
      id uuid primary key,
      desk text not null,
      slot_at timestamptz not null,
      rank smallint not null,
      title_en text not null,
      signal_job_id text,
      post_url text,
      published_at timestamptz
    );
    alter table public.shortlist enable row level security;
    create table public.leads (id int primary key, title text);
    insert into public.leads values (1, 'lead');
    insert into public.shortlist (id, desk, slot_at, rank, title_en, signal_job_id) values
      ('${LINKED}', 'VI', now(), 1, 'linked', 'job-1'),
      ('${UNLINKED}', 'FA', now(), 1, 'unlinked', null);
  `);
  await admin.query(await readFile(MIGRATION, 'utf8'));
  await admin.query("alter role engine_writer with login password 'engine-writer-test'");
  const url = new URL(adminUrl);
  url.username = 'engine_writer';
  url.password = 'engine-writer-test';
  writerUrl = url.toString();
});

after(async () => {
  await admin?.end();
});

async function asWriter(sql: string) {
  const client = new pg.Client({ connectionString: writerUrl });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

async function assertDenied(sql: string) {
  await assert.rejects(asWriter(sql), (err: { code?: string }) => err.code === '42501');
}

test('engine_writer: links a post on its own shortlist row', { skip: !adminUrl }, async () => {
  const confirm = createConfirmDeskPost(createDeskQuery(writerUrl));
  const post = { postUrl: 'https://www.facebook.com/reel/1', publishedAt: '2026-12-09T07:01:30Z' };

  assert.equal(await confirm('job-1', post), 'updated');
  assert.equal(await confirm('job-without-row', post), 'no-row');

  const { rows } = await admin.query(
    'select post_url, published_at from public.shortlist where id = $1',
    [LINKED],
  );
  assert.equal(rows[0].post_url, post.postUrl);
  assert.equal(rows[0].published_at.toISOString(), '2026-12-09T07:01:30.000Z');
});

test('engine_writer: writes the metric columns', { skip: !adminUrl }, async () => {
  const confirm = createConfirmDeskMetrics(createDeskQuery(writerUrl));
  const metrics = {
    views24h: 300,
    views7d: null,
    plays: 282,
    avgWatchTimeS: 3.909,
    reactions: 5,
    comments: 1,
    shares: 0,
    metricsUpdatedAt: '2026-12-10T08:00:00Z',
  };

  assert.equal(await confirm('job-1', metrics), 'updated');
  assert.equal(await confirm('job-without-row', metrics), 'no-row');

  const { rows } = await admin.query(
    `select views_24h, views_7d, plays, avg_watch_time_s, reactions, comments, shares,
       metrics_updated_at from public.shortlist where id = $1`,
    [LINKED],
  );
  assert.deepEqual(
    { ...rows[0], metrics_updated_at: rows[0].metrics_updated_at.toISOString() },
    {
      views_24h: 300,
      views_7d: null,
      plays: 282,
      avg_watch_time_s: '3.91',
      reactions: 5,
      comments: 1,
      shares: 0,
      metrics_updated_at: '2026-12-10T08:00:00.000Z',
    },
  );
});

test('engine_writer: cannot read other columns or tables', { skip: !adminUrl }, async () => {
  await assertDenied('select title_en from public.shortlist');
  await assertDenied('select post_url from public.shortlist');
  await assertDenied('select * from public.leads');
});

test(
  'engine_writer: cannot insert, delete or update other columns',
  { skip: !adminUrl },
  async () => {
    await assertDenied(
      "insert into public.shortlist (id, desk, slot_at, rank, title_en) values (gen_random_uuid(), 'x', now(), 1, 'x')",
    );
    await assertDenied(`delete from public.shortlist where id = '${LINKED}'`);
    await assertDenied(`update public.shortlist set title_en = 'x' where id = '${LINKED}'`);
    await assertDenied("update public.leads set title = 'x'");
  },
);

test(
  'engine_writer: rows without a signal_job_id are out of reach',
  { skip: !adminUrl },
  async () => {
    const seen = await asWriter('select id from public.shortlist');
    assert.deepEqual(
      seen.rows.map((r) => r.id),
      [LINKED],
    );
    const res = await asWriter(
      `update public.shortlist set post_url = 'https://x.test' where id = '${UNLINKED}'`,
    );
    assert.equal(res.rowCount, 0);
  },
);
