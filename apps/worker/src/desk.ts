import type { ArtifactRow, ArtifactsRepo } from '@signal-studio/db/repos';
import pg from 'pg';

import type { Logger } from './logger.ts';

/**
 * News pipeline steps 1.2/1.3: the news desk's own Supabase project keeps a
 * `shortlist` row per planned post, linked to the engine job by
 * `signal_job_id`. The engine stays the source of truth (the post link is
 * its `publish` artifact) and copies it onto that row. The connection is the
 * least-privilege `engine_writer` role (supabase/desk-migrations), which can
 * only update the post/metric columns of rows that already have a
 * `signal_job_id`: a job with no row (any non-desk job) is skipped, never
 * inserted.
 */

export type DeskPost = { postUrl: string; publishedAt: string };

export type ConfirmDeskPost = (jobId: string, post: DeskPost) => Promise<'updated' | 'no-row'>;

export type DeskQuery = (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }>;

// The post a shortlist row links to: the job's Facebook post, else its first
// post with a link. `published_at` is when the engine recorded it as posted.
export function postFromArtifacts(artifacts: ArtifactRow[]): DeskPost | undefined {
  const posts = artifacts
    .filter((a) => a.stage_name === 'publish' && a.kind === 'post' && /^https?:\/\//.test(a.url))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const post = posts.find((a) => a.metadata.platform === 'facebook') ?? posts[0];
  return post ? { postUrl: post.url, publishedAt: post.created_at } : undefined;
}

export function createConfirmDeskPost(query: DeskQuery): ConfirmDeskPost {
  return async (jobId, post) => {
    const res = await query(
      'update public.shortlist set post_url = $2, published_at = $3 where signal_job_id = $1',
      [jobId, post.postUrl, post.publishedAt],
    );
    return (res.rowCount ?? 0) > 0 ? 'updated' : 'no-row';
  };
}

// One short connection per call: the desk sees a few posts a day, so a pool
// held open by the worker (and by one-shot CLI commands) isn't worth it.
// Supabase's pooler serves a certificate from its own CA, so TLS is on
// without verifying the chain unless the URL sets its own `sslmode`.
export function createDeskQuery(connectionString: string): DeskQuery {
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
  const ssl =
    local || /[?&]sslmode=/.test(connectionString) ? undefined : { rejectUnauthorized: false };
  return async (sql, params) => {
    const client = new pg.Client({ connectionString, ssl, connectionTimeoutMillis: 15_000 });
    await client.connect();
    try {
      return await client.query(sql, params);
    } finally {
      await client.end();
    }
  };
}

// Right after a job is delivered. The post is already out, so this never
// throws: a failure only warns, and `ss desk-sync` retries it.
export async function syncDeskPost(
  jobId: string,
  artifactsRepo: Pick<ArtifactsRepo, 'listForJob'>,
  confirm: ConfirmDeskPost | undefined,
  logger: Logger,
): Promise<void> {
  if (!confirm) return;
  try {
    const post = postFromArtifacts(await artifactsRepo.listForJob(jobId));
    if (!post) return;
    if ((await confirm(jobId, post)) === 'no-row') {
      logger.warn('no desk shortlist row for this job, post link not synced', { jobId });
    } else {
      logger.info('desk shortlist row linked to the post', { jobId, postUrl: post.postUrl });
    }
  } catch (err) {
    logger.warn('desk sync failed, ss desk-sync will retry it', {
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
