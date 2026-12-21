import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ArtifactRow } from '@signal-studio/db/repos';

import { deskMetrics, dueSnapshots, facebookReel, snapshotMetadata } from './views.ts';

const POSTED = '2026-12-09T07:00:00Z';
const at = (hours: number) => Date.parse(POSTED) + hours * 60 * 60 * 1000;

function row(
  kind: string,
  metadata: Record<string, unknown>,
  createdAt = POSTED,
  url = '',
): ArtifactRow {
  return {
    id: `${kind}-${createdAt}`,
    org_id: 'org',
    job_id: 'job',
    stage_name: 'publish',
    kind,
    url,
    metadata,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

const METRICS = {
  views: 300,
  plays: 282,
  avgWatchTimeS: 3.909,
  reactions: 5,
  comments: 1,
  shares: 0,
};

test('facebookReel: the job’s Facebook reel, not a photo post or another platform', () => {
  const reel = row(
    'post',
    { platform: 'facebook', postId: '149' },
    POSTED,
    'https://www.facebook.com/reel/149',
  );
  assert.deepEqual(
    facebookReel([
      row('post', { platform: 'youtube', postId: 'yt' }, POSTED, 'https://youtu.be/yt'),
      row('post', { platform: 'facebook', postId: '1_2' }, POSTED, 'https://www.facebook.com/1_2'),
      reel,
    ]),
    { videoId: '149', url: 'https://www.facebook.com/reel/149', postedAt: POSTED },
  );
  assert.equal(facebookReel([]), undefined);
});

test('dueSnapshots: each snapshot only inside its window, and only once', () => {
  assert.deepEqual(dueSnapshots(POSTED, [], at(23.9)), []);
  assert.deepEqual(dueSnapshots(POSTED, [], at(24)), ['24h']);
  assert.deepEqual(dueSnapshots(POSTED, [], at(47.9)), ['24h']);
  assert.deepEqual(dueSnapshots(POSTED, [], at(48)), []);
  assert.deepEqual(dueSnapshots(POSTED, [row('metrics', { snapshot: '24h' })], at(30)), []);
  assert.deepEqual(dueSnapshots(POSTED, [row('metrics', { snapshot: '24h' })], at(7 * 24)), ['7d']);
  assert.deepEqual(dueSnapshots(POSTED, [], at(8 * 24)), []);
});

test('snapshotMetadata: records the real age it was taken at', () => {
  assert.deepEqual(
    snapshotMetadata('24h', { videoId: '149', url: 'u', postedAt: POSTED }, METRICS, at(24.46)),
    { snapshot: '24h', platform: 'facebook', videoId: '149', ageHours: 24.5, ...METRICS },
  );
});

test('deskMetrics: each window’s views and the latest snapshot’s other numbers', () => {
  assert.equal(deskMetrics([]), undefined);
  const day = row('metrics', { snapshot: '24h', ...METRICS }, '2026-12-10T07:30:00Z');
  assert.deepEqual(deskMetrics([day]), {
    views24h: 300,
    views7d: null,
    plays: 282,
    avgWatchTimeS: 3.909,
    reactions: 5,
    comments: 1,
    shares: 0,
    metricsUpdatedAt: '2026-12-10T07:30:00Z',
  });
  const week = row(
    'metrics',
    { snapshot: '7d', ...METRICS, views: 900, plays: 850, shares: 4 },
    '2026-12-16T07:30:00Z',
  );
  assert.deepEqual(deskMetrics([day, week]), {
    views24h: 300,
    views7d: 900,
    plays: 850,
    avgWatchTimeS: 3.909,
    reactions: 5,
    comments: 1,
    shares: 4,
    metricsUpdatedAt: '2026-12-16T07:30:00Z',
  });
});
