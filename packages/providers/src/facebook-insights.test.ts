import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createReelInsights } from './facebook-insights.ts';

const env = { FB_ACCESS_TOKEN_FR: 'tok-fr' };

// Shape copied from a live FR reel's /video_insights (2026-12-21).
const LIVE = {
  data: [
    {
      name: 'post_video_likes_by_reaction_type',
      period: 'lifetime',
      values: [{ value: { REACTION_WOW: 1, REACTION_LIKE: 2, REACTION_SORRY: 2 } }],
    },
    { name: 'post_video_avg_time_watched', period: 'lifetime', values: [{ value: 3909 }] },
    {
      name: 'post_video_social_actions',
      period: 'lifetime',
      values: [{ value: { COMMENT: 1, SHARE: 3 } }],
    },
    { name: 'blue_reels_play_count', period: 'lifetime', values: [{ value: 282 }] },
    { name: 'fb_reels_total_plays', period: 'lifetime', values: [{ value: 300 }] },
  ],
};

test('createReelInsights: maps a reel’s lifetime insights, token in the header only', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const insights = createReelInsights({
    env,
    fetchFn: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(LIVE));
    }) as typeof fetch,
  });

  assert.deepEqual(await insights('FR', '1498482049077024'), {
    views: 300,
    plays: 282,
    avgWatchTimeS: 3.909,
    reactions: 5,
    comments: 1,
    shares: 3,
  });
  assert.equal(calls[0].url, 'https://graph.facebook.com/v22.0/1498482049077024/video_insights');
  assert.doesNotMatch(calls[0].url, /tok-fr/);
  assert.deepEqual(calls[0].init?.headers, { Authorization: 'Bearer tok-fr' });
});

test('createReelInsights: missing metrics count as zero', async () => {
  const insights = createReelInsights({
    env,
    fetchFn: (async () => new Response('{"data":[]}')) as unknown as typeof fetch,
  });
  assert.deepEqual(await insights('FR', '1'), {
    views: 0,
    plays: 0,
    avgWatchTimeS: 0,
    reactions: 0,
    comments: 0,
    shares: 0,
  });
});

test('createReelInsights: fails on a Graph error or a missing token', async () => {
  const insights = createReelInsights({
    env,
    fetchFn: (async () =>
      new Response('{"error":{"code":190}}', { status: 400 })) as unknown as typeof fetch,
  });
  await assert.rejects(insights('FR', '1'), /Graph 400/);
  await assert.rejects(insights('VI', '1'), /FB_ACCESS_TOKEN_VI not set/);
});
