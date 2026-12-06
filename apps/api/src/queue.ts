import { assertJobTransition } from '@signal-studio/core/state';
import type { JobRow } from '@signal-studio/db/repos';

import type { AppDeps } from './app.ts';

/**
 * Moves a `created`/`awaiting_assets` job to `queued` and dispatches it —
 * shared by `POST /jobs/:id/queue` and the MCP `queue_job` tool (Track P,
 * P.1), so a claude.ai Project can start a render with no dashboard step.
 * Returns an error message when the job is in any other status. The caller
 * has already checked the job exists and belongs to the org.
 */
export async function queueJob(
  deps: Pick<AppDeps, 'jobsRepo' | 'dispatcher'>,
  job: JobRow,
): Promise<string | null> {
  if (job.status !== 'created' && job.status !== 'awaiting_assets') {
    return `Job is "${job.status}", not created/awaiting_assets`;
  }
  assertJobTransition(job.status, 'queued');
  await deps.jobsRepo.updateStatus(job.id, 'queued');
  await deps.dispatcher.dispatch(job.id);
  return null;
}

// A job the worker is rendering right now: it would overwrite the status
// when it finishes, so cancel and delete wait until it stops.
const IN_FLIGHT = new Set(['dispatched', 'running']);
const DELETABLE = new Set(['created', 'awaiting_assets', 'failed', 'cancelled']);

/**
 * Cancels a job that isn't rendering (created, queued, waiting for review or
 * a publish time, or failed and due a retry). Shared by the MCP `cancel_job`
 * tool. Returns an error message when it can't.
 */
export async function cancelJob(
  deps: Pick<AppDeps, 'jobsRepo'>,
  job: JobRow,
): Promise<string | null> {
  if (IN_FLIGHT.has(job.status)) {
    return `Job is "${job.status}" (rendering now); cancel it once it reaches review or fails`;
  }
  try {
    assertJobTransition(job.status, 'cancelled');
  } catch {
    return `Job is "${job.status}", cannot be cancelled`;
  }
  await deps.jobsRepo.updateStatus(job.id, 'cancelled');
  return null;
}

/**
 * Deletes a created, awaiting_assets, failed or cancelled job that posted
 * nothing. Shared by the MCP `delete_job` tool.
 */
export async function deleteJob(
  deps: Pick<AppDeps, 'jobsRepo' | 'createArtifactsRepo'>,
  job: JobRow,
): Promise<string | null> {
  if (!DELETABLE.has(job.status)) {
    return `Job is "${job.status}"; only created, awaiting_assets, failed or cancelled jobs can be deleted (cancel it first)`;
  }
  const artifacts = await deps.createArtifactsRepo(job.org_id).listForJob(job.id);
  if (artifacts.some((a) => a.kind === 'post')) {
    return 'Job has a published post; it stays as the record of that post';
  }
  await deps.jobsRepo.delete(job.id);
  return null;
}
