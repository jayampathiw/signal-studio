import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ArtifactRow, JobRow } from '@signal-studio/db/repos';

import { createLogger } from '../logger.ts';
import { deskSyncCommand } from './desk-sync.ts';

const NOW = Date.parse('2026-12-10T12:00:00Z');

function job(id: string, updatedAt: string): JobRow {
  return { id, org_id: 'org', updated_at: updatedAt } as JobRow;
}

function postRow(jobId: string): ArtifactRow {
  return {
    id: `a-${jobId}`,
    org_id: 'org',
    job_id: jobId,
    stage_name: 'publish',
    kind: 'post',
    url: `https://www.facebook.com/reel/${jobId}`,
    metadata: { platform: 'facebook' },
    created_at: '2026-12-09T07:01:30Z',
    updated_at: '2026-12-09T07:01:30Z',
  };
}

test('deskSyncCommand: syncs jobs delivered in the window, sorts out missing rows and failures', async () => {
  const confirmed: string[] = [];
  const result = await deskSyncCommand(
    { days: 8 },
    {
      now: () => NOW,
      listDelivered: async () => [
        job('vi-1', '2026-12-09T07:01:34Z'),
        job('fa-1', '2026-12-08T21:01:00Z'),
        job('manual', '2026-12-07T10:00:00Z'),
        job('flaky', '2026-12-06T10:00:00Z'),
        job('no-post', '2026-12-06T09:00:00Z'),
        job('old', '2026-11-20T10:00:00Z'),
      ],
      createArtifactsRepo: () => ({
        listForJob: async (jobId: string) => (jobId === 'no-post' ? [] : [postRow(jobId)]),
        record: async () => {
          throw new Error('no snapshots without views deps');
        },
      }),
      confirmDeskPost: async (jobId, post) => {
        if (jobId === 'flaky') throw new Error('connection reset');
        confirmed.push(`${jobId} ${post.postUrl}`);
        return jobId === 'manual' ? 'no-row' : 'updated';
      },
    },
    createLogger({ level: 'error' }),
  );

  assert.deepEqual(result.updated, ['vi-1', 'fa-1']);
  assert.deepEqual(result.noRow, ['manual']);
  assert.deepEqual(result.failed, [{ jobId: 'flaky', error: 'connection reset' }]);
  assert.ok(!confirmed.some((c) => c.startsWith('old ')));
  assert.ok(confirmed.includes('vi-1 https://www.facebook.com/reel/vi-1'));
});

test('deskSyncCommand: takes due views snapshots once and copies them to the desk', async () => {
  const reel = {
    ...postRow('fa-2'),
    url: 'https://www.facebook.com/reel/149',
    metadata: { platform: 'facebook', postId: '149' },
    created_at: '2026-12-09T08:00:00Z',
  };
  const stored: ArtifactRow[] = [reel];
  const insightsCalls: string[] = [];
  const deskWrites: unknown[] = [];
  const deps = (now: string) => ({
    now: () => Date.parse(now),
    listDelivered: async () => [job('fa-2', '2026-12-09T08:00:05Z')],
    createArtifactsRepo: () => ({
      listForJob: async () => [...stored],
      record: async (
        jobId: string,
        stage: string,
        kind: string,
        url: string,
        metadata: Record<string, unknown>,
      ) => {
        const row = { ...reel, id: `m${stored.length}`, kind, url, metadata, created_at: now };
        stored.push(row);
        return row;
      },
    }),
    confirmDeskPost: async () => 'updated' as const,
    views: {
      facebookPageRef: async () => 'FR',
      reelInsights: async (pageRef: string, videoId: string) => {
        insightsCalls.push(`${pageRef} ${videoId}`);
        return { views: 300, plays: 282, avgWatchTimeS: 3.9, reactions: 5, comments: 1, shares: 0 };
      },
      confirmDeskMetrics: async (_jobId: string, m: unknown) => {
        deskWrites.push(m);
        return 'updated' as const;
      },
    },
  });
  const logger = createLogger({ level: 'error' });

  // 12 h in: nothing due, nothing to copy yet.
  let result = await deskSyncCommand({ days: 8 }, deps('2026-12-09T20:00:00Z'), logger);
  assert.deepEqual(result.snapshots, []);
  assert.equal(deskWrites.length, 0);

  // 25 h in: the 24 h snapshot, once.
  result = await deskSyncCommand({ days: 8 }, deps('2026-12-10T09:00:00Z'), logger);
  assert.deepEqual(result.snapshots, ['fa-2:24h']);
  result = await deskSyncCommand({ days: 8 }, deps('2026-12-10T10:00:00Z'), logger);
  assert.deepEqual(result.snapshots, []);
  assert.deepEqual(insightsCalls, ['FR 149']);
  assert.equal(stored[1].metadata.snapshot, '24h');
  assert.equal(stored[1].metadata.ageHours, 25);
  assert.deepEqual(deskWrites.at(-1), {
    views24h: 300,
    views7d: null,
    plays: 282,
    avgWatchTimeS: 3.9,
    reactions: 5,
    comments: 1,
    shares: 0,
    metricsUpdatedAt: '2026-12-10T09:00:00Z',
  });
});

test('deskSyncCommand: a job with no shortlist row gets no snapshot', async () => {
  const result = await deskSyncCommand(
    { days: 8 },
    {
      now: () => Date.parse('2026-12-10T09:00:00Z'),
      listDelivered: async () => [job('policy', '2026-12-09T08:00:05Z')],
      createArtifactsRepo: () => ({
        listForJob: async () => [
          { ...postRow('policy'), metadata: { platform: 'facebook', postId: '1' } },
        ],
        record: async () => {
          throw new Error('should not snapshot');
        },
      }),
      confirmDeskPost: async () => 'no-row',
      views: {
        facebookPageRef: async () => 'PF',
        reelInsights: async () => {
          throw new Error('should not read insights');
        },
        confirmDeskMetrics: async () => 'no-row',
      },
    },
    createLogger({ level: 'error' }),
  );
  assert.deepEqual(result.noRow, ['policy']);
  assert.deepEqual(result.failed, []);
});
