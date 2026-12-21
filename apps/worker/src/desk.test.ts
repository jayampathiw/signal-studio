import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ArtifactRow } from '@signal-studio/db/repos';

import { createConfirmDeskPost, postFromArtifacts, syncDeskPost } from './desk.ts';
import type { Logger } from './logger.ts';

function row(partial: Partial<ArtifactRow>): ArtifactRow {
  return {
    id: 'a',
    org_id: 'org',
    job_id: 'job-1',
    stage_name: 'publish',
    kind: 'post',
    url: 'https://www.facebook.com/reel/1',
    metadata: { platform: 'facebook' },
    created_at: '2026-12-09T07:01:30Z',
    updated_at: '2026-12-09T07:01:30Z',
    ...partial,
  };
}

function recordingLogger() {
  const lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  const at = (level: string) => (message: string, meta?: Record<string, unknown>) =>
    lines.push({ level, message, meta });
  const logger: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  return { logger, lines };
}

test('postFromArtifacts: the Facebook post, with the time the engine recorded it', () => {
  const post = postFromArtifacts([
    row({ stage_name: 'render', kind: 'video', url: 'https://r2.test/fb.mp4', metadata: {} }),
    row({
      url: 'https://youtube.com/shorts/x',
      metadata: { platform: 'youtube' },
      created_at: '2026-12-09T07:00:00Z',
    }),
    row({ url: 'https://www.facebook.com/reel/159', created_at: '2026-12-09T07:01:30Z' }),
  ]);
  assert.deepEqual(post, {
    postUrl: 'https://www.facebook.com/reel/159',
    publishedAt: '2026-12-09T07:01:30Z',
  });
});

test('postFromArtifacts: nothing without a linked post (bare post ids, reel-finish markers)', () => {
  assert.equal(
    postFromArtifacts([
      row({ url: '1234567890' }),
      row({ stage_name: 'publish-finish', kind: 'reel-finished', url: '' }),
    ]),
    undefined,
  );
});

test('createConfirmDeskPost: updates by signal_job_id only, never inserts', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const confirm = createConfirmDeskPost(async (sql, params) => {
    calls.push({ sql, params });
    return { rowCount: params[0] === 'job-1' ? 1 : 0 };
  });

  const post = { postUrl: 'https://www.facebook.com/reel/1', publishedAt: '2026-12-09T07:01:30Z' };
  assert.equal(await confirm('job-1', post), 'updated');
  assert.equal(await confirm('manual-job', post), 'no-row');
  assert.match(
    calls[0].sql,
    /^update public\.shortlist set post_url = \$2, published_at = \$3 where signal_job_id = \$1$/,
  );
  assert.deepEqual(calls[0].params, ['job-1', post.postUrl, post.publishedAt]);
  assert.ok(calls.every((c) => !/insert/i.test(c.sql)));
});

test('syncDeskPost: a job with no shortlist row warns and is skipped', async () => {
  const { logger, lines } = recordingLogger();
  await syncDeskPost('job-1', { listForJob: async () => [row({})] }, async () => 'no-row', logger);
  assert.deepEqual(
    lines.map((l) => [l.level, l.message]),
    [['warn', 'no desk shortlist row for this job, post link not synced']],
  );
});

test('syncDeskPost: never throws when the desk is unreachable', async () => {
  const { logger, lines } = recordingLogger();
  await syncDeskPost(
    'job-1',
    { listForJob: async () => [row({})] },
    async () => {
      throw new Error('connect ETIMEDOUT');
    },
    logger,
  );
  assert.equal(lines[0].level, 'warn');
  assert.equal(lines[0].meta?.error, 'connect ETIMEDOUT');
});

test('syncDeskPost: does nothing without DESK_DATABASE_URL or without a post', async () => {
  const { logger, lines } = recordingLogger();
  let listed = false;
  await syncDeskPost(
    'job-1',
    {
      listForJob: async () => {
        listed = true;
        return [];
      },
    },
    undefined,
    logger,
  );
  assert.equal(listed, false);

  let confirmed = false;
  await syncDeskPost(
    'job-1',
    { listForJob: async () => [] },
    async () => {
      confirmed = true;
      return 'updated';
    },
    logger,
  );
  assert.equal(confirmed, false);
  assert.equal(lines.length, 0);
});
