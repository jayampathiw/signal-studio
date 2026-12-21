import type { ArtifactsRepo, JobRow } from '@signal-studio/db/repos';

import { postFromArtifacts, type ConfirmDeskPost } from '../desk.ts';
import type { Logger } from '../logger.ts';

/**
 * News pipeline step 1.2: `ss desk-sync [--days 8]` copies the post link of
 * every job delivered in the last N days onto its desk shortlist row. Run
 * nightly, it retries any sync that failed at delivery time, and run once it
 * backfills posts made before the sync existed. Jobs with no shortlist row
 * are skipped, never inserted.
 */

export type DeskSyncOptions = { days: number };

export type DeskSyncDeps = {
  listDelivered: () => Promise<JobRow[]>;
  createArtifactsRepo: (orgId: string) => Pick<ArtifactsRepo, 'listForJob'>;
  confirmDeskPost: ConfirmDeskPost;
  now?: () => number;
};

export type DeskSyncResult = {
  updated: string[];
  noRow: string[];
  failed: Array<{ jobId: string; error: string }>;
};

export async function deskSyncCommand(
  opts: DeskSyncOptions,
  deps: DeskSyncDeps,
  logger: Logger,
): Promise<DeskSyncResult> {
  const since = (deps.now?.() ?? Date.now()) - opts.days * 24 * 60 * 60 * 1000;
  const jobs = (await deps.listDelivered()).filter((j) => Date.parse(j.updated_at) >= since);
  const result: DeskSyncResult = { updated: [], noRow: [], failed: [] };

  for (const job of jobs) {
    try {
      const post = postFromArtifacts(await deps.createArtifactsRepo(job.org_id).listForJob(job.id));
      if (!post) continue;
      if ((await deps.confirmDeskPost(job.id, post)) === 'updated') {
        result.updated.push(job.id);
      } else {
        result.noRow.push(job.id);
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
    failed: result.failed.length,
  });
  return result;
}
