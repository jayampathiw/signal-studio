import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { JobRow } from '@signal-studio/db/repos';

import { createLogger } from '../logger.ts';
import { deskSyncCommand } from './desk-sync.ts';

const NOW = Date.parse('2026-12-10T12:00:00Z');

function job(id: string, updatedAt: string): JobRow {
  return { id, org_id: 'org', updated_at: updatedAt } as JobRow;
}

function postRow(jobId: string) {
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
