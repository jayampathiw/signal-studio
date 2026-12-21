const FB_API = 'https://graph.facebook.com/v22.0';

/**
 * A Facebook reel's lifetime numbers, from `/{video-id}/video_insights`
 * with the page's own token (no extra permission: the post object's
 * reactions/comments/shares summary needs `pages_read_user_content`, which
 * these tokens don't have, so engagement comes from the insights too).
 * `views` is `fb_reels_total_plays` (plays including replays, what Facebook
 * shows as views); `plays` is `blue_reels_play_count` (first plays only).
 */
export type ReelMetrics = {
  views: number;
  plays: number;
  avgWatchTimeS: number;
  reactions: number;
  comments: number;
  shares: number;
};

export type ReelInsights = (pageRef: string, videoId: string) => Promise<ReelMetrics>;

type InsightsOpts = {
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
};

type Metric = { name: string; values?: Array<{ value?: unknown }> };

const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const sum = (v: unknown) =>
  v && typeof v === 'object' ? Object.values(v).reduce<number>((t, n) => t + num(n), 0) : 0;

export function createReelInsights(opts?: InsightsOpts): ReelInsights {
  const env = opts?.env ?? process.env;
  const fetchFn = opts?.fetchFn ?? fetch;
  return async (pageRef, videoId) => {
    const token = env[`FB_ACCESS_TOKEN_${pageRef}`];
    if (!token) throw new Error(`reel insights: FB_ACCESS_TOKEN_${pageRef} not set`);
    const res = await fetchFn(`${FB_API}/${videoId}/video_insights`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`reel insights ${videoId}: Graph ${res.status}: ${await res.text()}`);
    }
    const metrics = ((await res.json()) as { data?: Metric[] }).data ?? [];
    const value = (name: string) => metrics.find((m) => m.name === name)?.values?.[0]?.value;
    const actions = value('post_video_social_actions') as Record<string, unknown> | undefined;
    return {
      views: num(value('fb_reels_total_plays')),
      plays: num(value('blue_reels_play_count')),
      avgWatchTimeS: num(value('post_video_avg_time_watched')) / 1000,
      reactions: sum(value('post_video_likes_by_reaction_type')),
      comments: num(actions?.COMMENT),
      shares: num(actions?.SHARE),
    };
  };
}
