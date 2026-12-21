import type { ArtifactRow } from '@signal-studio/db/repos';
import type { ReelMetrics } from '@signal-studio/providers/facebook-insights';

import type { DeskQuery } from './desk.ts';

/**
 * News pipeline step 1.3: a Facebook reel's numbers are snapshotted at 24 h
 * and 7 d after posting, each stored once on the engine job as a `metrics`
 * artifact (the engine is the source of truth), then copied onto the desk
 * shortlist row. A snapshot is only taken inside its window: a reel first
 * seen after 48 h gets no 24 h number rather than a later one passed off as
 * it. `ageHours` records how late inside the window it really was taken.
 */

export const METRICS_KIND = 'metrics';

const HOUR = 60 * 60 * 1000;
export const SNAPSHOTS = [
  { name: '24h', from: 24 * HOUR, until: 48 * HOUR },
  { name: '7d', from: 7 * 24 * HOUR, until: 8 * 24 * HOUR },
] as const;

export type SnapshotName = (typeof SNAPSHOTS)[number]['name'];

export type FacebookReel = { videoId: string; url: string; postedAt: string };

// The job's Facebook reel: its publish artifact's postId is the video id.
export function facebookReel(artifacts: ArtifactRow[]): FacebookReel | undefined {
  const post = artifacts.find(
    (a) =>
      a.stage_name === 'publish' &&
      a.kind === 'post' &&
      a.metadata.platform === 'facebook' &&
      /\/reel\//.test(a.url) &&
      typeof a.metadata.postId === 'string',
  );
  return post
    ? { videoId: post.metadata.postId as string, url: post.url, postedAt: post.created_at }
    : undefined;
}

export function snapshotsTaken(artifacts: ArtifactRow[]): ArtifactRow[] {
  return artifacts
    .filter((a) => a.stage_name === 'publish' && a.kind === METRICS_KIND)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function dueSnapshots(postedAt: string, taken: ArtifactRow[], now: number): SnapshotName[] {
  const age = now - Date.parse(postedAt);
  const done = new Set(taken.map((a) => a.metadata.snapshot));
  return SNAPSHOTS.filter((s) => age >= s.from && age < s.until && !done.has(s.name)).map(
    (s) => s.name,
  );
}

export function snapshotMetadata(
  name: SnapshotName,
  reel: FacebookReel,
  metrics: ReelMetrics,
  now: number,
): Record<string, unknown> {
  const ageHours = Math.round(((now - Date.parse(reel.postedAt)) / HOUR) * 10) / 10;
  return { snapshot: name, platform: 'facebook', videoId: reel.videoId, ageHours, ...metrics };
}

export type DeskMetrics = {
  views24h: number | null;
  views7d: number | null;
  plays: number;
  avgWatchTimeS: number;
  reactions: number;
  comments: number;
  shares: number;
  metricsUpdatedAt: string;
};

// What the desk row shows: each window's views, and the latest snapshot's
// other numbers.
export function deskMetrics(taken: ArtifactRow[]): DeskMetrics | undefined {
  const latest = taken.at(-1);
  if (!latest) return undefined;
  const views = (name: SnapshotName) => {
    const s = taken.find((a) => a.metadata.snapshot === name);
    return s ? (s.metadata.views as number) : null;
  };
  const m = latest.metadata as unknown as ReelMetrics;
  return {
    views24h: views('24h'),
    views7d: views('7d'),
    plays: m.plays,
    avgWatchTimeS: m.avgWatchTimeS,
    reactions: m.reactions,
    comments: m.comments,
    shares: m.shares,
    metricsUpdatedAt: latest.created_at,
  };
}

export type ConfirmDeskMetrics = (
  jobId: string,
  metrics: DeskMetrics,
) => Promise<'updated' | 'no-row'>;

export function createConfirmDeskMetrics(query: DeskQuery): ConfirmDeskMetrics {
  return async (jobId, m) => {
    const res = await query(
      `update public.shortlist set views_24h = $2, views_7d = $3, plays = $4,
         avg_watch_time_s = $5, reactions = $6, comments = $7, shares = $8,
         metrics_updated_at = $9
       where signal_job_id = $1`,
      [
        jobId,
        m.views24h,
        m.views7d,
        m.plays,
        m.avgWatchTimeS,
        m.reactions,
        m.comments,
        m.shares,
        m.metricsUpdatedAt,
      ],
    );
    return (res.rowCount ?? 0) > 0 ? 'updated' : 'no-row';
  };
}
