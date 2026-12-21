import type { ArtifactsRepo, JobRow } from '@signal-studio/db/repos';
import type { ReelInsights } from '@signal-studio/providers/facebook-insights';

import { postFromArtifacts, type ConfirmDeskPost } from '../desk.ts';
import type { Logger } from '../logger.ts';
import {
  deskMetrics,
  dueSnapshots,
  facebookReel,
  METRICS_KIND,
  snapshotMetadata,
  snapshotsTaken,
  type ConfirmDeskMetrics,
} from '../views.ts';

/**
 * News pipeline steps 1.2/1.3: `ss desk-sync [--days 8]` copies the post
 * link of every job delivered in the last N days onto its desk shortlist
 * row, takes any 24 h / 7 d views snapshot now due (views.ts) and copies the
 * numbers too. The worker runs it every hour; run by hand it retries
 * failures and backfills post links made before the sync existed. Jobs with
 * no shortlist row are skipped, never inserted.
 */

export type DeskSyncOptions = { days: number };

export type DeskViewsDeps = {
  // The credentialRef of the job's project's Facebook publish target.
  facebookPageRef: (job: JobRow) => Promise<string | undefined>;
  reelInsights: ReelInsights;
  confirmDeskMetrics: ConfirmDeskMetrics;
};

export type DeskSyncDeps = {
  listDelivered: () => Promise<JobRow[]>;
  createArtifactsRepo: (orgId: string) => Pick<ArtifactsRepo, 'listForJob' | 'record'>;
  confirmDeskPost: ConfirmDeskPost;
  views?: DeskViewsDeps;
  now?: () => number;
};

export type DeskSyncResult = {
  updated: string[];
  noRow: string[];
  snapshots: string[];
  failed: Array<{ jobId: string; error: string }>;
};

export async function deskSyncCommand(
  opts: DeskSyncOptions,
  deps: DeskSyncDeps,
  logger: Logger,
): Promise<DeskSyncResult> {
  const now = deps.now?.() ?? Date.now();
  const since = now - opts.days * 24 * 60 * 60 * 1000;
  const jobs = (await deps.listDelivered()).filter((j) => Date.parse(j.updated_at) >= since);
  const result: DeskSyncResult = { updated: [], noRow: [], snapshots: [], failed: [] };

  for (const job of jobs) {
    try {
      const artifactsRepo = deps.createArtifactsRepo(job.org_id);
      const artifacts = await artifactsRepo.listForJob(job.id);
      const post = postFromArtifacts(artifacts);
      if (!post) continue;
      if ((await deps.confirmDeskPost(job.id, post)) === 'updated') {
        result.updated.push(job.id);
      } else {
        result.noRow.push(job.id);
        continue;
      }
      if (deps.views) {
        const taken = await takeSnapshots(job, artifacts, artifactsRepo, deps.views, now, result);
        const metrics = deskMetrics(taken);
        if (metrics) await deps.views.confirmDeskMetrics(job.id, metrics);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed.push({ jobId: job.id, error });
      logger.error('desk sync failed for job', { jobId: job.id, error });
    }
  }

  logger.info('desk sync done', {
    days: opts.days,
    delivered: jobs.length,
    updated: result.updated.length,
    noShortlistRow: result.noRow.length,
    snapshots: result.snapshots.length,
    failed: result.failed.length,
  });
  return result;
}

async function takeSnapshots(
  job: JobRow,
  artifacts: Awaited<ReturnType<ArtifactsRepo['listForJob']>>,
  artifactsRepo: Pick<ArtifactsRepo, 'record'>,
  views: DeskViewsDeps,
  now: number,
  result: DeskSyncResult,
) {
  const taken = snapshotsTaken(artifacts);
  const reel = facebookReel(artifacts);
  if (!reel) return taken;
  const due = dueSnapshots(reel.postedAt, taken, now);
  if (due.length === 0) return taken;

  const pageRef = await views.facebookPageRef(job);
  if (!pageRef) throw new Error('views: project has no facebook publish target');
  const metrics = await views.reelInsights(pageRef, reel.videoId);
  for (const name of due) {
    taken.push(
      await artifactsRepo.record(
        job.id,
        'publish',
        METRICS_KIND,
        reel.url,
        snapshotMetadata(name, reel, metrics, now),
      ),
    );
    result.snapshots.push(`${job.id}:${name}`);
  }
  return taken;
}
